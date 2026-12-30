// Command dsh-tsnet-helper joins a tailnet with tsnet (userspace, no tailscaled)
// and reverse-proxies that node's HTTPS/HTTP port to the local DSH listener.
//
// Why this exists instead of just running tailscale.com/cmd/tsnet-proxy:
//
//  1. DSH's browser trust fence reads the literal `Host` header and compares any
//     `Origin` against it. `httputil.ReverseProxy.SetURL` rewrites `Host` to the
//     backend, so a stock proxy turns every same-origin API call into a 403.
//     This helper keeps the fence meaningful by enforcing the Origin policy
//     itself and then presenting the request to DSH as a loopback call.
//  2. The browser cannot be trusted to assert who it is, so the tailnet identity
//     from WhoIs is signed with a per-install secret and handed to DSH as a
//     header only this process can mint. The DSH plugin verifies that HMAC and
//     never looks at unsigned Tailscale-User-* headers.
//  3. The sidecar reports machine-readable state on stdout so the plugin can
//     show node state, FQDN and login URLs in its settings page.
package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale.com/tsnet"
)

const version = "0.1.0"

// Credentials arrives on stdin so the auth key never shows up in argv or ps.
type credentials struct {
	Secret       string `json:"secret"`
	AuthKey      string `json:"authKey"`
	ClientSecret string `json:"clientSecret"`
}

type options struct {
	target      string
	hostname    string
	dir         string
	listen      string
	mode        string // tls | http
	tag         string
	allowTagged bool
	verbose     bool
}

// event is one JSON line on stdout.
type event struct {
	Type     string   `json:"type"`
	Message  string   `json:"message,omitempty"`
	State    string   `json:"state,omitempty"`
	FQDN     string   `json:"fqdn,omitempty"`
	URL      string   `json:"url,omitempty"`
	IP4      string   `json:"ip4,omitempty"`
	IP6      string   `json:"ip6,omitempty"`
	NumPeers int      `json:"peers,omitempty"`
	Version  string   `json:"version,omitempty"`
	Errors   []string `json:"errors,omitempty"`
}

var outMu sync.Mutex

func emit(ev event) {
	if ev.Version == "" {
		ev.Version = version
	}
	outMu.Lock()
	defer outMu.Unlock()
	line, err := json.Marshal(ev)
	if err != nil {
		return
	}
	os.Stdout.Write(append(line, '\n'))
	os.Stdout.Sync()
}

var authURLPattern = regexp.MustCompile(`https://login\.tailscale\.com/[A-Za-z0-9/]+`)

func main() {
	opts := options{}
	flag.StringVar(&opts.target, "target", "http://127.0.0.1:3080", "local DSH origin to proxy to")
	flag.StringVar(&opts.hostname, "hostname", "dsh", "tailnet node name")
	flag.StringVar(&opts.dir, "dir", "", "tsnet state directory (created if absent)")
	flag.StringVar(&opts.listen, "listen", ":443", "tailnet listen address")
	flag.StringVar(&opts.mode, "mode", "tls", "tls (Tailscale-issued certificate) or http")
	flag.StringVar(&opts.tag, "tag", "", "optional advertised tag, e.g. tag:dsh")
	flag.BoolVar(&opts.allowTagged, "allow-tagged", true, "accept callers from tagged nodes that have no user identity")
	flag.BoolVar(&opts.verbose, "v", false, "verbose tsnet backend logging to stderr")
	flag.Parse()
	if err := run(opts); err != nil {
		fail(err.Error())
	}
}

func run(opts options) error {
	target, err := url.Parse(opts.target)
	if err != nil || target.Host == "" {
		return fmt.Errorf("bad --target: %s", opts.target)
	}
	if opts.dir == "" {
		return errors.New("--dir is required")
	}
	if err := os.MkdirAll(opts.dir, 0o700); err != nil {
		return fmt.Errorf("state dir: %w", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	control := newNodeControl(ctx, cancel)
	defer control.close()

	creds, err := readCredentials(ctx, os.Stdin, 30*time.Second)
	if ctx.Err() != nil {
		return nil
	}
	if err != nil {
		return err
	}
	if creds.Secret == "" {
		return errors.New("stdin must carry a non-empty secret")
	}

	srv := &tsnet.Server{
		Hostname: opts.hostname,
		Dir:      opts.dir,
		AuthKey:  creds.AuthKey,
		Logf: func(format string, args ...any) {
			if opts.verbose {
				fmt.Fprintf(os.Stderr, format+"\n", args...)
			}
		},
		UserLogf: func(format string, args ...any) {
			msg := fmt.Sprintf(format, args...)
			if u := authURLPattern.FindString(msg); u != "" {
				emit(event{Type: "auth-url", URL: u, Message: msg})
				return
			}
			emit(event{Type: "log", Message: msg})
		},
	}
	if creds.ClientSecret != "" {
		srv.ClientSecret = creds.ClientSecret
	}
	if opts.tag != "" {
		srv.AdvertiseTags = []string{opts.tag}
	}
	return runNode(ctx, srv.Close, func() (event, error) {
		status, err := srv.Up(ctx)
		if err != nil {
			return event{}, fmt.Errorf("tsnet up: %w", err)
		}
		control.ready(srv, opts.listen)
		fqdn := strings.TrimSuffix(status.Self.DNSName, ".")
		if fqdn == "" {
			return event{}, errors.New("tailnet did not assign a DNS name (is MagicDNS enabled?)")
		}
		scheme := "https"
		if opts.mode != "tls" {
			scheme = "http"
		}
		ip4, ip6 := srv.TailscaleIPs()
		return event{Type: "ready", State: "running", FQDN: fqdn, URL: scheme + "://" + fqdn,
			IP4: ip4.String(), IP6: ip6.String(), NumPeers: len(status.Peer)}, nil
	}, func() (net.Listener, error) { return listen(srv, opts) }, func(ready event) http.Handler {
		go watchState(ctx, srv, ready.URL)
		return newProxy(target, ready.URL, creds.Secret, opts.allowTagged, srv, ready.FQDN)
	}, emit, 5*time.Second)
}

// runNode owns the node and listener until serving and graceful shutdown finish.
func runNode(ctx context.Context, closeNode func() error, up func() (event, error),
	listenFn func() (net.Listener, error), handler func(event) http.Handler,
	publish func(event), shutdownTimeout time.Duration) error {
	defer closeNode()
	publish(event{Type: "state", State: "starting"})
	ready, err := up()
	if err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
	if ctx.Err() != nil {
		return nil
	}
	ln, err := listenFn()
	if err != nil {
		return err
	}
	defer ln.Close()
	if ctx.Err() != nil {
		return nil
	}
	server := &http.Server{Handler: handler(ready), ReadHeaderTimeout: 30 * time.Second}
	publish(ready)
	serveDone := make(chan error, 1)
	go func() { serveDone <- server.Serve(ln) }()
	select {
	case err := <-serveDone:
		_ = server.Close()
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancel()
		if err := server.Shutdown(shutdownCtx); err != nil {
			// Shutdown does not close active connections after its deadline.
			_ = server.Close()
		}
		err := <-serveDone
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}

func listen(srv *tsnet.Server, opts options) (net.Listener, error) {
	if opts.mode == "tls" {
		ln, err := srv.ListenTLS("tcp", opts.listen)
		if err != nil {
			// The most common cause is a tailnet without HTTPS certificates.
			return nil, fmt.Errorf("ListenTLS %s failed (enable HTTPS certificates for this tailnet): %w", opts.listen, err)
		}
		return ln, nil
	}
	return srv.Listen("tcp", opts.listen)
}

func readCredentials(ctx context.Context, input io.Reader, timeout time.Duration) (credentials, error) {
	const maxCredentials = 1024 * 1024
	type result struct {
		data []byte
		err  error
	}
	// stdin may be an inherited blocking descriptor. Closing it from another
	// goroutine is not guaranteed to interrupt its read, so never wait for the
	// reader on cancellation. The buffered result also cannot block it; main
	// returns and the process exits even if the inherited read remains blocked.
	done := make(chan result, 1)
	go func() {
		data, err := io.ReadAll(io.LimitReader(input, maxCredentials+1))
		done <- result{data, err}
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return credentials{}, ctx.Err()
	case <-timer.C:
		return credentials{}, errors.New("timed out reading stdin credentials")
	case r := <-done:
		if r.err != nil {
			return credentials{}, fmt.Errorf("reading stdin credentials: %w", r.err)
		}
		if len(r.data) > maxCredentials {
			return credentials{}, errors.New("stdin credentials exceed size limit")
		}
		var c credentials
		if err := json.Unmarshal(r.data, &c); err != nil {
			return credentials{}, errors.New("invalid stdin credentials")
		}
		return c, nil
	}
}

func watchState(ctx context.Context, srv *tsnet.Server, publicOrigin string) {
	lc, err := srv.LocalClient()
	if err != nil {
		return
	}
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	last := ""
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		status, err := lc.Status(ctx)
		if err != nil {
			continue
		}
		state := string(status.BackendState)
		if state == last {
			continue
		}
		last = state
		emit(event{Type: "state", State: state, URL: publicOrigin, FQDN: strings.TrimSuffix(status.Self.DNSName, ".")})
	}
}

// identity is the verified tailnet caller, forwarded to DSH under a signature.
type identity struct {
	Login  string
	Node   string
	Tagged bool
}

type proxy struct {
	rev          *httputil.ReverseProxy
	publicOrigin string
	targetHost   string
	secret       []byte
	allowTagged  bool
	lc           func() (whoisFunc, error)
}

type whoisFunc func(ctx context.Context, remoteAddr string) (identity, error)

func newProxy(target *url.URL, publicOrigin, secret string, allowTagged bool, srv *tsnet.Server, fqdn string) http.Handler {
	p := &proxy{
		publicOrigin: publicOrigin,
		targetHost:   target.Host,
		secret:       []byte(secret),
		allowTagged:  allowTagged,
		lc: func() (whoisFunc, error) {
			lc, err := srv.LocalClient()
			if err != nil {
				return nil, err
			}
			return func(ctx context.Context, remoteAddr string) (identity, error) {
				who, err := lc.WhoIs(ctx, remoteAddr)
				if err != nil {
					return identity{}, err
				}
				return identity{
					Login:  who.UserProfile.LoginName,
					Node:   who.Node.ComputedName,
					Tagged: who.Node.IsTagged(),
				}, nil
			}, nil
		},
	}
	p.rev = &httputil.ReverseProxy{
		// Flush immediately so SSE frames and chat tokens are not buffered.
		FlushInterval: -1,
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL.Scheme = target.Scheme
			r.Out.URL.Host = target.Host
			// DSH's fence only trusts loopback / bind address / configured
			// trusted hosts. We already enforced the Origin policy below, so
			// present this hop as the loopback call it is.
			r.Out.Host = p.targetHost
			r.Out.Header.Del("Origin")
			stripSpoofableHeaders(r.Out.Header)
			for _, h := range []string{"X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-For", "Forwarded"} {
				r.Out.Header.Del(h)
			}
			id := identityFrom(ctx(r))
			if id.Login != "" || id.Node != "" {
				issued := strconv.FormatInt(time.Now().Unix(), 10)
				r.Out.Header.Set("X-Dsh-Tsnet-User", id.Login)
				r.Out.Header.Set("X-Dsh-Tsnet-Node", id.Node)
				r.Out.Header.Set("X-Dsh-Tsnet-Issued", issued)
				r.Out.Header.Set("X-Dsh-Tsnet-Sig", p.sign(signaturePayload(id.Login, id.Node, issued)))
				if id.Tagged {
					r.Out.Header.Set("X-Dsh-Tsnet-Tagged", "1")
				}
			}
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			emit(event{Type: "error", Message: "proxy: " + err.Error()})
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte("dsh-tsnet: backend unreachable\n"))
		},
	}
	return p
}

func (p *proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !p.originAllowed(r) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte("dsh-tsnet: cross-origin request refused\n"))
		return
	}
	whois, err := p.lc()
	if err != nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	id, err := whois(r.Context(), r.RemoteAddr)
	if err != nil {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte("dsh-tsnet: unknown caller\n"))
		return
	}
	if id.Tagged && !p.allowTagged {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte("dsh-tsnet: tagged nodes are not allowed\n"))
		return
	}
	if id.Login == "" && id.Node == "" {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	ctx := context.WithValue(r.Context(), identityKey{}, id)
	p.rev.ServeHTTP(w, r.WithContext(ctx))
}

// originAllowed reproduces the part of DSH's browser fence that this hop must
// own: a browser may talk to us from our own public origin, never from another
// site. Anything cross-site is refused before DSH sees a request.
func (p *proxy) originAllowed(r *http.Request) bool {
	if strings.EqualFold(r.Header.Get("Sec-Fetch-Site"), "cross-site") {
		return false
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		// Navigations and non-browser clients carry no Origin. A state-changing
		// request from a page would have one, so absence is acceptable here.
		return true
	}
	ou, err := url.Parse(origin)
	if err != nil {
		return false
	}
	pu, err := url.Parse(p.publicOrigin)
	if err != nil {
		return false
	}
	return strings.EqualFold(ou.Scheme, pu.Scheme) && strings.EqualFold(ou.Host, pu.Host)
}

// signaturePayload keeps the three fields unambiguous: a caller cannot move a
// separator into its own login and reshape the signed message.
func signaturePayload(login, node, issued string) string {
	return login + "\x00" + node + "\x00" + issued
}

func (p *proxy) sign(payload string) string {
	mac := hmac.New(sha256.New, p.secret)
	mac.Write([]byte(payload))
	return hex.EncodeToString(mac.Sum(nil))
}

// Names clients may send to impersonate a tailnet caller; they are dropped
// before the signed values are installed.
func stripSpoofableHeaders(h http.Header) {
	names := []string{
		"Tailscale-User-Login", "Tailscale-User-Name", "Tailscale-User-Profile-Pic",
		"Tailscale-App-Capabilities", "Tailscale-Funnel-Request", "Tailscale-Headers-Info",
		"X-Dsh-Tsnet-User", "X-Dsh-Tsnet-Node", "X-Dsh-Tsnet-Issued", "X-Dsh-Tsnet-Sig",
		"X-Dsh-Tsnet-Tagged",
	}
	for key := range h {
		norm := strings.ReplaceAll(key, "_", "-")
		for _, name := range names {
			if strings.EqualFold(norm, name) {
				delete(h, key)
				break
			}
		}
	}
}

type identityKey struct{}

func identityFrom(ctx context.Context) identity {
	if v, ok := ctx.Value(identityKey{}).(identity); ok {
		return v
	}
	return identity{}
}

func ctx(r *httputil.ProxyRequest) context.Context { return r.In.Context() }

func fail(msg string) {
	emit(event{Type: "error", Message: msg})
	log.SetFlags(0)
	log.Print(msg)
	os.Exit(1)
}
