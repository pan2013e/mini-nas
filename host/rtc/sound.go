package main

import (
	"encoding/base64"
	"errors"
	"fmt"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
	"github.com/pion/webrtc/v4/pkg/media/samplebuilder"
	"io"
	"strings"
	"time"
)

// A separate peer keeps audio optional and independent from screen capture.
func soundTrack(pc *webrtc.PeerConnection) (*webrtc.TrackLocalStaticSample, error) {
	t, err := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2,
	}, "system", "desktop-audio")
	if err != nil {
		return nil, err
	}
	sender, err := pc.AddTrack(t)
	if err != nil {
		return nil, err
	}
	go func() {
		for {
			if _, _, err := sender.ReadRTCP(); err != nil {
				return
			}
		}
	}()
	return t, nil
}
func sendSound(pc *webrtc.PeerConnection, t *webrtc.TrackLocalStaticSample, input io.Reader) error {
	for {
		packet, err := block(input, 1276)
		if err != nil {
			return err
		}
		switch pc.ConnectionState() {
		case webrtc.PeerConnectionStateClosed, webrtc.PeerConnectionStateFailed:
			return errors.New("audio closed")
		case webrtc.PeerConnectionStateConnected:
			if err := t.WriteSample(media.Sample{Data: packet, Duration: 20 * time.Millisecond}); err != nil {
				return err
			}
		}
	}
}

// Audio from the browser goes only to the native virtual input. No recording.
func micTrack(pc *webrtc.PeerConnection) error {
	_, err := pc.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
	if err != nil {
		return err
	}
	pc.OnTrack(func(t *webrtc.TrackRemote, r *webrtc.RTPReceiver) {
		if !strings.EqualFold(t.Codec().MimeType, webrtc.MimeTypeOpus) {
			return
		}
		// Reorder short bursts. Never hold the mic behind a prolonged gap.
		b := samplebuilder.New(3, &codecs.OpusPacket{}, 48000)
		for {
			p, _, err := t.ReadRTP()
			if err != nil {
				return
			}
			if len(p.Payload) == 0 || len(p.Payload) > 1275 {
				continue
			}
			b.Push(p)
			for s := b.Pop(); s != nil; s = b.Pop() {
				fmt.Println("M", base64.StdEncoding.EncodeToString(s.Data))
			}
		}
	})
	return nil
}
