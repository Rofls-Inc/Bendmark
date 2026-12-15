package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestLiveControl(t *testing.T) {
	state := newFaultState(faultConfig{seed: 42})
	server, err := startHealthServer("127.0.0.1:0", state)
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	put := func(body string, status int) {
		t.Helper()
		req, err := http.NewRequest("PUT", "http://"+server.Addr+"/config", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		res, err := testClient().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != status {
			t.Fatalf("%s: %v", body, res.Status)
		}
	}
	writer := delayedWriter{destination: &bytes.Buffer{}, live: state, context: t.Context()}
	put(`{"delay_ms":60,"drop_percent":100}`, 200)
	put(`{"delay_ms":-2}`, 400)
	put(`{"upstream":"elsewhere"}`, 400)
	put(`{"reset_after_ms":10001}`, 400)
	if state.current().config.dropRate != 1 {
		t.Fatal("invalid update replaced valid settings")
	}
	start := time.Now()
	if _, err := writer.Write([]byte("x")); err != nil || time.Since(start) < 60*time.Millisecond {
		t.Fatal("existing writer did not apply delay")
	}
	if err := checkHealth("http://" + server.Addr + "/health"); err != nil {
		t.Fatal(err)
	}
	put("{}", 200)
	if state.current().config != state.initial {
		t.Fatal("reset failed")
	}
	state.active.Store(&policy{config: faultConfig{dropRate: 1}, expires: time.Now().Add(-time.Second)})
	if state.current().config != state.initial {
		t.Fatal("expired fault remained active")
	}
}

func TestControlRequiresJSON(t *testing.T) {
	state := newFaultState(faultConfig{})
	w := httptest.NewRecorder()
	state.ServeHTTP(w, httptest.NewRequest("PUT", "/config", strings.NewReader("{}")))
	if w.Code != http.StatusUnsupportedMediaType {
		t.Fatal(w.Code)
	}
}
