// One send-only peer per approved desktop. The parent writes one length-prefixed
// offer, then length-prefixed H.264 access units. Never persist SDP or pixels.
package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/pion/ice/v4"
	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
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
	// Only the browser initiates ICE checks. Ignore all supplied destinations.
	lines := []string{}
	sections := 0
	for _, line := range strings.Split(offer, "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.HasPrefix(line, "m=") {
			sections++
			if !strings.HasPrefix(line, "m=video ") {
				return errors.New("not video")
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
	api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return err
	}
	defer pc.Close()
	track, err := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000, SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"}, "screen", "desktop")
	if err != nil {
		return err
	}
	sender, err := pc.AddTrack(track)
	if err != nil {
		return err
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
	if !strings.Contains(sdp, "a=candidate:") || !strings.Contains(sdp, "H264/90000") {
		return errors.New("no candidate or codec")
	}
	if err = json.NewEncoder(os.Stdout).Encode(map[string]string{"sdp": sdp}); err != nil {
		return err
	}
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
				case *rtcp.ReceiverReport:
					for _, report := range x.Reports {
						fmt.Println("L", report.FractionLost)
					}
				}
			}
		}
	}()
	last := time.Now()
	connected := false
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
			connected = false
			continue
		}
		if !connected {
			fmt.Println("K")
			connected = true
		}
		now := time.Now()
		delta := now.Sub(last)
		if delta < time.Millisecond {
			delta = time.Millisecond
		}
		if delta > time.Second {
			delta = time.Second
		}
		if err = track.WriteSample(media.Sample{Data: frame, Duration: delta}); err != nil {
			return err
		}
		last = now
	}
}
func main() {
	if run() != nil {
		os.Exit(1)
	}
}
