// One send-only peer per approved desktop. The parent writes one length-prefixed
// offer, then length-prefixed H.264 access units or Opus packets. Never persist SDP or pixels.
package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/pion/ice/v4"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
	"io"
	"net"
	"os"
	"strings"
	"time"
)

func local(ip net.IP) bool {
	v := ip.To4()
	return v != nil && (ip.IsPrivate() || v[0] == 100 && (v[1]&192) == 64)
}
func block(r io.Reader, max uint32) ([]byte, error) {
	var n uint32
	if err := binary.Read(r, binary.BigEndian, &n); err != nil {
		return nil, err
	}
	if n == 0 || n > max {
		return nil, errors.New("invalid size")
	}
	buf := make([]byte, n)
	_, err := io.ReadFull(r, buf)
	return buf, err
}
func run() error {
	input := bufio.NewReader(os.Stdin)
	data, err := block(input, 65536)
	if err != nil {
		return err
	}
	offer := string(data)
	mic := len(os.Args) == 2 && os.Args[1] == "--mic"
	audio := mic || (len(os.Args) == 2 && os.Args[1] == "--audio")
	kind, codec := "m=video ", "H264/90000"
	if audio {
		kind, codec = "m=audio ", "opus/48000/2"
	}
	// Only the browser initiates ICE checks. Ignore all supplied destinations.
	lines := []string{}
	sections := 0
	for _, line := range strings.Split(offer, "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.HasPrefix(line, "m=") {
			sections++
			if !strings.HasPrefix(line, kind) {
				return errors.New("unexpected track")
			}
		}
		if !strings.HasPrefix(line, "a=candidate:") && line != "a=end-of-candidates" {
			lines = append(lines, line)
		}
	}
	if sections != 1 {
		return errors.New("invalid offer")
	}
	var se webrtc.SettingEngine
	se.SetLite(true)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	se.SetIPFilter(local)
	se.SetInterfaceFilter(func(s string) bool { return strings.HasPrefix(s, "en") || strings.HasPrefix(s, "utun") })
	se.SetICETimeouts(5*time.Second, 10*time.Second, 2*time.Second)
	netState := &link{origin: time.Now()}
	var api *webrtc.API
	if audio {
		api = webrtc.NewAPI(webrtc.WithSettingEngine(se))
	} else {
		api, err = netState.api(se)
		if err != nil {
			return err
		}
	}
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return err
	}
	defer pc.Close()
	// A still desktop may not produce another frame. Wake the capture side
	// from the peer state callback, independent of the frame reader.
	failed := make(chan struct{}, 1)
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateFailed || state == webrtc.PeerConnectionStateClosed {
			select {
			case failed <- struct{}{}:
			default:
			}
		}
		if state == webrtc.PeerConnectionStateConnected {
			fmt.Println("C")
		}
	})
	var sound *webrtc.TrackLocalStaticSample
	var track *webrtc.TrackLocalStaticRTP
	var sender *webrtc.RTPSender
	if mic {
		if err = micTrack(pc); err != nil {
			return err
		}
	} else if audio {
		sound, err = soundTrack(pc)
		if err != nil {
			return err
		}
	} else {
		track, err = webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000, SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"}, "screen", "desktop")
		if err != nil {
			return err
		}
		sender, err = pc.AddTrack(track)
		if err != nil {
			return err
		}
	}
	if err = pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: strings.Join(lines, "\r\n")}); err != nil {
		return err
	}
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		return err
	}
	complete := webrtc.GatheringCompletePromise(pc)
	if err = pc.SetLocalDescription(answer); err != nil {
		return err
	}
	select {
	case <-complete:
	case <-time.After(5 * time.Second):
		return errors.New("gather timeout")
	}
	sdp := pc.LocalDescription().SDP
	if !strings.Contains(sdp, "a=candidate:") || !strings.Contains(sdp, codec) {
		return errors.New("no candidate or codec")
	}
	if err = json.NewEncoder(os.Stdout).Encode(map[string]string{"sdp": sdp}); err != nil {
		return err
	}
	if mic {
		done := make(chan error, 1)
		go func() { _, e := input.ReadByte(); done <- e }()
		select {
		case <-failed:
			return errors.New("microphone disconnected")
		case e := <-done:
			return e
		}
	}
	if audio {
		return sendSound(pc, sound, input)
	}
	origin := time.Now()
	go func() {
		for {
			packets, _, e := sender.ReadRTCP()
			if e != nil {
				return
			}
			for _, pkt := range packets {
				switch x := pkt.(type) {
				case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
					fmt.Println("K")
				case *rtcp.TransportLayerCC:
					netState.feedback()
				case *rtcp.ReceiverReport:
					for _, report := range x.Reports {
						netState.lossReport(report.FractionLost)
					}
				}
			}
		}
	}()
	// Desktop frames arrive irregularly. Apply elapsed ticks to this frame,
	// so a long idle interval never becomes a delay on the next keystroke.
	packetizer := rtp.NewPacketizerWithOptions(1180, &codecs.H264Payloader{}, rtp.NewRandomSequencer(), 90000)
	var previous int64
	for {
		frame, e := block(input, 8<<20)
		if e != nil {
			return e
		}
		state := pc.ConnectionState()
		if state == webrtc.PeerConnectionStateFailed {
			return errors.New("failed")
		}
		if state != webrtc.PeerConnectionStateConnected {
			continue
		}
		ticks := time.Since(origin).Microseconds() * 90 / 1000
		if ticks <= previous {
			ticks = previous + 1
		}
		packetizer.SkipSamples(uint32(ticks - previous))
		// A congested path cannot absorb keyframes as one UDP burst.
		// Space large frames in small batches, never wait past the next frame.
		packets := packetizer.Packetize(frame, 0)
		span := burstSpan(len(packets), time.Duration(ticks-previous)*time.Second/90000, int64(time.Since(netState.origin)) < netState.spreadUntil.Load())
		previous = ticks
		start := time.Now()
		for i, pkt := range packets {
			if span != 0 && i != 0 && i%4 == 0 {
				time.Sleep(span*time.Duration(i)/time.Duration(len(packets)) - time.Since(start))
			}
			netState.bytes.Add(uint64(pkt.MarshalSize()))
			if err = track.WriteRTP(pkt); err != nil {
				return err
			}
		}
	}
}
func burstSpan(n int, frame time.Duration, loss bool) time.Duration {
	if !loss || n < 9 {
		return 0
	}
	return min(32*time.Millisecond, frame*2/3, time.Duration(n)*time.Millisecond)
}
func main() {
	if run() != nil {
		os.Exit(1)
	}
}
