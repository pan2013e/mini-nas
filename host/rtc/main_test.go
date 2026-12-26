package main

import (
	"testing"
	"time"
)

func TestBurstSpan(t *testing.T) {
	for _, tc := range []struct {
		n    int
		ms   int
		loss bool
		want int
	}{
		{120, 30, false, 0}, {6, 60, true, 0}, {100, 15, true, 10}, {100, 200, true, 32}, {10, 90, true, 10},
	} {
		if got := burstSpan(tc.n, time.Duration(tc.ms)*time.Millisecond, tc.loss); got != time.Duration(tc.want)*time.Millisecond {
			t.Fatalf("%+v: %v", tc, got)
		}
	}
}
