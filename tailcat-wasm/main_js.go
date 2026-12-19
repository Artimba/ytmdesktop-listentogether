//go:build js && wasm

// Hardened WebAssembly entrypoint for YTMDesktop Listen Together.
//
// Imports upstream github.com/tailscale/tailcat unmodified and ensures every
// js.Func handle and per-connection read buffer is released deterministically
// on close() so long-lived sessions and friend probes do not leak memory.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"syscall/js"
	"time"

	"github.com/tailscale/tailcat"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

func main() {
	js.Global().Set("tailcatListen", js.FuncOf(tailcatListen))
	js.Global().Set("tailcatDial", js.FuncOf(tailcatDial))
	if f := js.Global().Get("onTailcatReady"); f.Type() == js.TypeFunction {
		f.Invoke()
	}
	select {}
}

// tailcatListen starts a tailcat server in WASM.
//
// Options:
//
//	{
//	  derpMapURL: string,          // required absolute URL of JSON DERP map
//	  privateKey?: string,         // optional tailcat.PrivateKey JSON
//	  verbose?: boolean,           // optional console logging
//	  timeoutMs?: number,          // optional expand timeout (default 30000)
//	  onConnection: (conn) => {},  // called per incoming tunneled TCP stream
//	}
//
// Resolves to { addr, privateKeyJSON, close }.
func tailcatListen(this js.Value, args []js.Value) any {
	if len(args) != 1 || args[0].Type() != js.TypeObject {
		return rejectedPromise(errors.New("tailcatListen requires an options object"))
	}
	opts := args[0]
	onConnection := opts.Get("onConnection")
	derpMapURL := optString(opts, "derpMapURL")
	keyJSON := optString(opts, "privateKey")
	timeout := optDurationMs(opts, "timeoutMs", 30*time.Second)
	logf := optLogf(opts)

	return makePromise(func() (any, error) {
		if onConnection.Type() != js.TypeFunction {
			return nil, errors.New("onConnection function is required")
		}
		if derpMapURL == "" {
			return nil, errors.New("derpMapURL is required")
		}

		pk := &tailcat.PrivateKey{}
		if keyJSON != "" {
			if err := json.Unmarshal([]byte(keyJSON), pk); err != nil {
				return nil, fmt.Errorf("parsing privateKey: %w", err)
			}
		} else {
			pk = tailcat.NewPrivateKey()
			pk.Public.RegionID = -1
		}
		if pk.Public.PresharedKey.IsZero() {
			pk.Public.PresharedKey = tailcat.NewPresharedKey()
		}

		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()

		ci := pk.Public
		if err := ci.Expand(ctx, tailcat.ExpandForServer, tailcat.DERPMapURL(derpMapURL)); err != nil {
			return nil, fmt.Errorf("Expand: %w", err)
		}
		if len(ci.Region) == 0 {
			return nil, errors.New("Expand returned no DERP regions")
		}
		reg := ci.Region[0]
		if pk.Public.RegionID <= 0 {
			pk.Public.RegionID = reg.RegionID
		}
		addr := pk.Public.Addr()
		keyOut, err := json.Marshal(pk)
		if err != nil {
			return nil, err
		}

		srv := &tailcat.Server{
			Key:          pk.Private,
			PresharedKey: pk.Public.PresharedKey,
			Logf:         logf,
			Region:       reg,
		}
		srv.OnTCP = func(port uint16) (handler func(net.Conn)) {
			return func(c net.Conn) {
				onConnection.Invoke(makeJSConn(c, port, nil))
			}
		}
		if err := srv.Start(); err != nil {
			srv.Close()
			return nil, fmt.Errorf("Server.Start: %w", err)
		}

		var closeOnce sync.Once
		var closeFn js.Func
		closeFn = js.FuncOf(func(this js.Value, args []js.Value) any {
			closeOnce.Do(func() {
				go func() {
					srv.Close()
					closeFn.Release()
				}()
			})
			return nil
		})

		return map[string]any{
			"addr":           string(addr),
			"privateKeyJSON": string(keyOut),
			"close":          closeFn,
		}, nil
	})
}

// tailcatDial connects to a tailcat server and dials a single TCP stream.
//
// Options:
//
//	{
//	  addr: string,          // required "tc..." capability address
//	  derpMapURL?: string,   // optional absolute URL of JSON DERP map
//	  privateKey?: string,   // optional tailcat.PrivateKey JSON
//	  port?: number,         // optional TCP port (default 1)
//	  timeoutMs?: number,    // optional dial timeout (default 30000)
//	  verbose?: boolean,
//	}
func tailcatDial(this js.Value, args []js.Value) any {
	if len(args) != 1 || args[0].Type() != js.TypeObject {
		return rejectedPromise(errors.New("tailcatDial requires an options object"))
	}
	opts := args[0]
	addr := optString(opts, "addr")
	derpMapURL := optString(opts, "derpMapURL")
	keyJSON := optString(opts, "privateKey")
	timeout := optDurationMs(opts, "timeoutMs", 30*time.Second)
	logf := optLogf(opts)
	port := uint16(1)
	if p := opts.Get("port"); p.Type() == js.TypeNumber {
		port = uint16(p.Int())
	}

	return makePromise(func() (any, error) {
		if addr == "" {
			return nil, errors.New("addr is required")
		}
		priv := key.NewNode()
		if keyJSON != "" {
			var pk tailcat.PrivateKey
			if err := json.Unmarshal([]byte(keyJSON), &pk); err != nil {
				return nil, fmt.Errorf("parsing privateKey: %w", err)
			}
			priv = pk.Private
		}
		cl := &tailcat.Client{
			Server:     tailcat.Addr(addr),
			Key:        priv,
			Logf:       logf,
			DERPMapURL: derpMapURL,
		}
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()

		if err := pingUntil(ctx, cl); err != nil {
			cl.Close()
			return nil, err
		}
		c, err := cl.DialTCPPort(ctx, port)
		if err != nil {
			cl.Close()
			return nil, fmt.Errorf("DialTCPPort: %w", err)
		}
		return makeJSConn(c, port, func() { cl.Close() }), nil
	})
}

func pingUntil(ctx context.Context, cl *tailcat.Client) error {
	var lastErr error
	for {
		attemptStart := time.Now()
		pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		_, err := cl.Ping(pctx)
		cancel()
		if err == nil {
			return nil
		}
		lastErr = err
		if ctx.Err() != nil {
			return fmt.Errorf("ping: %w (last error: %v)", ctx.Err(), lastErr)
		}
		lower := strings.ToLower(err.Error())
		if strings.Contains(lower, "not found in derp map") ||
			strings.Contains(lower, "unknown region") ||
			strings.Contains(lower, "invalid tailcat address") ||
			strings.Contains(lower, "parsing") {
			return fmt.Errorf("ping: %w", err)
		}
		if wait := 250*time.Millisecond - time.Since(attemptStart); wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return fmt.Errorf("ping: %w (last error: %v)", ctx.Err(), lastErr)
			case <-timer.C:
			}
		}
	}
}

// makeJSConn wraps a tunneled TCP connection as a JS object and deterministically
// releases all js.Func handles and its 64 KiB read buffer on close().
func makeJSConn(c net.Conn, port uint16, onClose func()) js.Value {
	var (
		closed       atomic.Bool
		closeOnce    sync.Once
		bufMu        sync.Mutex
		buf          = make([]byte, 64<<10)
		readFn       js.Func
		writeFn      js.Func
		closeWriteFn js.Func
		closeFn      js.Func
	)

	readFn = js.FuncOf(func(this js.Value, args []js.Value) any {
		if closed.Load() {
			return makePromise(func() (any, error) {
				return js.Null(), nil
			})
		}
		return makePromise(func() (any, error) {
			bufMu.Lock()
			localBuf := buf
			bufMu.Unlock()
			if localBuf == nil || closed.Load() {
				return js.Null(), nil
			}
			n, err := c.Read(localBuf)
			if n > 0 {
				u8 := js.Global().Get("Uint8Array").New(n)
				js.CopyBytesToJS(u8, localBuf[:n])
				return u8, nil
			}
			if err == nil || errors.Is(err, io.EOF) || closed.Load() {
				return js.Null(), nil
			}
			return nil, err
		})
	})

	writeFn = js.FuncOf(func(this js.Value, args []js.Value) any {
		if closed.Load() {
			return rejectedPromise(net.ErrClosed)
		}
		if len(args) != 1 {
			return rejectedPromise(errors.New("write requires a Uint8Array"))
		}
		b := make([]byte, args[0].Get("length").Int())
		js.CopyBytesToGo(b, args[0])
		return makePromise(func() (any, error) {
			if closed.Load() {
				return nil, net.ErrClosed
			}
			if _, err := c.Write(b); err != nil {
				return nil, err
			}
			return js.Undefined(), nil
		})
	})

	closeWriteFn = js.FuncOf(func(this js.Value, args []js.Value) any {
		if closed.Load() {
			return rejectedPromise(net.ErrClosed)
		}
		return makePromise(func() (any, error) {
			cw, ok := c.(interface{ CloseWrite() error })
			if !ok {
				return nil, errors.New("connection does not support half-close")
			}
			if err := cw.CloseWrite(); err != nil {
				return nil, err
			}
			return js.Undefined(), nil
		})
	})

	closeFn = js.FuncOf(func(this js.Value, args []js.Value) any {
		closeOnce.Do(func() {
			closed.Store(true)
			bufMu.Lock()
			buf = nil
			bufMu.Unlock()
			go func() {
				_ = c.Close()
				if onClose != nil {
					// Allow gVisor netstack / WireGuard / DERP to transmit the queued
					// TCP FIN before tearing down the underlying tailcat client.
					time.Sleep(150 * time.Millisecond)
					onClose()
				}
				readFn.Release()
				writeFn.Release()
				closeWriteFn.Release()
				closeFn.Release()
			}()
		})
		return nil
	})

	return js.ValueOf(map[string]any{
		"port":       int(port),
		"read":       readFn,
		"write":      writeFn,
		"closeWrite": closeWriteFn,
		"close":      closeFn,
	})
}

func optString(v js.Value, name string) string {
	if p := v.Get(name); p.Type() == js.TypeString {
		return p.String()
	}
	return ""
}

func optDurationMs(v js.Value, name string, fallback time.Duration) time.Duration {
	if p := v.Get(name); p.Type() == js.TypeNumber {
		ms := p.Int()
		if ms > 0 {
			return time.Duration(ms) * time.Millisecond
		}
	}
	return fallback
}

func optLogf(v js.Value) logger.Logf {
	if v.Get("verbose").Truthy() {
		return log.Printf
	}
	return logger.Discard
}

func makePromise(f func() (any, error)) js.Value {
	handler := js.FuncOf(func(this js.Value, args []js.Value) any {
		resolve, reject := args[0], args[1]
		go func() {
			if res, err := f(); err == nil {
				resolve.Invoke(res)
			} else {
				reject.Invoke(js.Global().Get("Error").New(err.Error()))
			}
		}()
		return nil
	})
	defer handler.Release()
	return js.Global().Get("Promise").New(handler)
}

func rejectedPromise(err error) js.Value {
	return js.Global().Get("Promise").Call("reject", js.Global().Get("Error").New(err.Error()))
}
