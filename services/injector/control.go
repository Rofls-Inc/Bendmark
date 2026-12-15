package main

import (
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"sync/atomic"
	"time"
)

// Immutable snapshots keep the accept loop and active streams on the same policy.
type policy struct {
	config  faultConfig
	expires time.Time
}

type faultState struct {
	initial faultConfig
	active  atomic.Pointer[policy]
}

func newFaultState(initial faultConfig) *faultState {
	state := &faultState{initial: initial}
	state.active.Store(&policy{config: initial})
	return state
}

func (s *faultState) current() *policy {
	p := s.active.Load()
	if !p.expires.IsZero() && !time.Now().Before(p.expires) {
		return &policy{config: s.initial}
	}
	return p
}

type controls struct {
	Delay  int `json:"delay_ms"`
	Jitter int `json:"jitter_ms"`
	Drop   int `json:"drop_percent"`
	Reset  int `json:"reset_after_ms"`
}

func (s *faultState) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPut {
		media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if media != "application/json" {
			http.Error(w, "application/json required", http.StatusUnsupportedMediaType)
			return
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
		dec.DisallowUnknownFields()
		var c *controls
		if dec.Decode(&c) != nil || c == nil || dec.Decode(new(any)) != io.EOF ||
			c.Delay < 0 || c.Delay > 3000 || c.Jitter < 0 || c.Jitter > 1000 ||
			c.Drop < 0 || c.Drop > 100 || c.Reset < 0 || c.Reset > 10000 {
			http.Error(w, "invalid fault settings", http.StatusBadRequest)
			return
		}
		p := &policy{config: faultConfig{
			delay: time.Duration(c.Delay) * time.Millisecond, jitter: time.Duration(c.Jitter) * time.Millisecond,
			dropRate: float64(c.Drop) / 100, resetAfter: time.Duration(c.Reset) * time.Millisecond, seed: s.initial.seed,
		}}
		// A lost controller must not leave the lab in a degraded state.
		if *c != (controls{}) {
			p.expires = time.Now().Add(time.Minute)
		}
		s.active.Store(p)
	}
	p := s.current()
	c := p.config
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(map[string]any{
		"delay_ms": c.delay.Milliseconds(), "jitter_ms": c.jitter.Milliseconds(),
		"drop_percent": int(c.dropRate*100 + 0.5), "reset_after_ms": c.resetAfter.Milliseconds(),
		"remaining_ms": max(int64(0), time.Until(p.expires).Milliseconds()),
	})
}
