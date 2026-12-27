package main

import (
	"fmt"
	"sync/atomic"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/cc"
	"github.com/pion/interceptor/pkg/gcc"
	"github.com/pion/rtp"
	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"
)

// Single peer, single video track. Do not add a second unbounded pacing queue.
// GCC consumes the receiver's packet-arrival feedback. The screen encoder
// uses it only under pressure: a static desktop is application-limited.
type link struct {
	estimator   atomic.Pointer[cc.BandwidthEstimator]
	bytes       atomic.Uint64
	spreadUntil atomic.Int64
	origin      time.Time
	last        time.Duration
	lastLoss    time.Duration
	sent        uint64
	loss        uint8
}

func (l *link) api(se webrtc.SettingEngine) (*webrtc.API, error) {
	m := &webrtc.MediaEngine{}
	if err := m.RegisterDefaultCodecs(); err != nil {
		return nil, err
	}
	reg := &interceptor.Registry{}
	c, err := cc.NewInterceptor(func() (cc.BandwidthEstimator, error) {
		e, err := gcc.NewSendSideBWE(
			gcc.SendSideBWEPacer(gcc.NewNoOpPacer()),
			gcc.SendSideBWEInitialBitrate(12_000_000),
			gcc.SendSideBWEMinBitrate(400_000),
			gcc.SendSideBWEMaxBitrate(32_000_000),
		)
		if err != nil {
			return nil, err
		}
		return videoEstimator{e}, nil
	})
	if err != nil {
		return nil, err
	}
	c.OnNewPeerConnection(func(_ string, b cc.BandwidthEstimator) { l.estimator.Store(&b) })
	reg.Add(c)
	if err = webrtc.ConfigureTWCCHeaderExtensionSender(m, reg); err != nil {
		return nil, err
	}
	if err = webrtc.RegisterDefaultInterceptors(m, reg); err != nil {
		return nil, err
	}
	return webrtc.NewAPI(webrtc.WithSettingEngine(se), webrtc.WithMediaEngine(m), webrtc.WithInterceptorRegistry(reg)), nil
}

// Receiver reports express the lost fraction in units of 1/256.
func (l *link) lossReport(n uint8) {
	now := time.Since(l.origin)
	if n > 0 {
		l.lastLoss = now
		l.loss = n
	}
	if n >= 5 {
		l.spreadUntil.Store(int64(now + 1500*time.Millisecond))
	}
	fmt.Println("L", n)
}

func (l *link) feedback() {
	now := time.Since(l.origin)
	estimator := l.estimator.Load()
	if estimator == nil || now-l.last < 400*time.Millisecond {
		return
	}
	total := l.bytes.Load()
	rate := int(float64(total-l.sent) * 8 / (now - l.last).Seconds())
	l.sent = total
	l.last = now
	if now-l.lastLoss > 2300*time.Millisecond {
		l.loss = 0
	}
	stats := (*estimator).GetStats()
	if stats["delayTargetBitrate"] == 0 {
		return
	}
	estimate := (*estimator).GetTargetBitrate()
	over := stats["usage"] == "overuse"
	if over && l.loss >= 3 {
		l.spreadUntil.Store(int64(now + time.Second))
	}
	fmt.Println("B", estimate, pressureBudget(l.loss, over, estimate, rate))
}

func pressureBudget(loss uint8, over bool, estimate, rate int) int {
	budget := 0
	if rate > 500_000 && ((over && estimate < rate && loss > 0) || loss >= 10) {
		budget = max(500_000, min(estimate*85/100, rate*9/10))
	}
	return budget
}

// Pion registers a writer under the primary media SSRC. Retransmissions
// have a separate SSRC and must not be sent through the primary-only pacer.
type videoEstimator struct{ cc.BandwidthEstimator }

func (e videoEstimator) AddStream(info *interceptor.StreamInfo, writer interceptor.RTPWriter) interceptor.RTPWriter {
	enabled := false
	for _, ext := range info.RTPHeaderExtensions {
		if ext.URI == sdp.TransportCCURI && ext.ID > 0 {
			enabled = true
			break
		}
	}
	if !enabled {
		return writer
	}
	primary := e.BandwidthEstimator.AddStream(info, writer)
	return interceptor.RTPWriterFunc(func(h *rtp.Header, b []byte, a interceptor.Attributes) (int, error) {
		if h.SSRC != info.SSRC {
			return writer.Write(h, b, a)
		}
		return primary.Write(h, b, a)
	})
}
