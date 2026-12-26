package main

import (
	"testing"

	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/cc"
	"github.com/pion/rtp"
	"github.com/pion/sdp/v3"
)

func TestPressureBudget(t *testing.T) {
	for _, tc := range []struct {
		loss                 uint8
		over                 bool
		estimate, rate, want int
	}{
		{0, true, 1_000_000, 5_000_000, 0}, // a quiet screen need not fill the link
		{3, false, 1_000_000, 5_000_000, 0},
		{4, true, 1_000_000, 5_000_000, 850_000},
		{10, false, 10_000_000, 5_000_000, 4_500_000},
		{20, true, 400_000, 2_000_000, 500_000},
		{20, true, 400_000, 100_000, 0},
	} {
		if got := pressureBudget(tc.loss, tc.over, tc.estimate, tc.rate); got != tc.want {
			t.Errorf("%+v: got %d", tc, got)
		}
	}
}

type mediaOnly struct {
	cc.BandwidthEstimator
	seen int
}

func (m *mediaOnly) AddStream(_ *interceptor.StreamInfo, w interceptor.RTPWriter) interceptor.RTPWriter {
	return interceptor.RTPWriterFunc(func(h *rtp.Header, b []byte, a interceptor.Attributes) (int, error) {
		m.seen++
		return w.Write(h, b, a)
	})
}

func TestRTXAndLegacyBypassEstimator(t *testing.T) {
	m := &mediaOnly{}
	e := videoEstimator{m}
	var delivered int
	sink := interceptor.RTPWriterFunc(func(h *rtp.Header, b []byte, a interceptor.Attributes) (int, error) {
		delivered++
		return len(b), nil
	})
	info := &interceptor.StreamInfo{SSRC: 1, SSRCRetransmission: 2}
	legacy := e.AddStream(info, sink)
	info.RTPHeaderExtensions = []interceptor.RTPHeaderExtension{{URI: sdp.TransportCCURI, ID: 3}}
	modern := e.AddStream(info, sink)
	for _, w := range []interceptor.RTPWriter{legacy, modern} {
		for _, ssrc := range []uint32{1, 2} {
			if _, err := w.Write(&rtp.Header{SSRC: ssrc}, nil, nil); err != nil {
				t.Fatal(err)
			}
		}
	}
	if delivered != 4 || m.seen != 1 {
		t.Fatalf("received %d, estimated %d", delivered, m.seen)
	}
}
