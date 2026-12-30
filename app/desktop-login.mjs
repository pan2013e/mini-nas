// Passive check required before using native desktop helpers or reusing approvals.
// A connected WebSocket is not evidence of Mac login. Recognize the negotiated
// RFB 3.8 or Apple 003.889 server success and ServerInit. Never retain client credentials, server
// challenges, names or framebuffer data. Unknown formats keep the Mac prompt.
export class DesktopLogin {
  authenticated = false;
  #sent = 0;
  #received = 0;
  #scheme = 0;
  #applePeer = true;
  #appleClient = true;
  #standardClient = true;
  #challenge = 0;
  #length = 0;
  #result = 0;
  #done = false;
  #width = 0;
  #height = 0;
  client(chunk) {
    if (this.#done || this.#sent >= 13) return;
    for (const byte of chunk) {
      const i = this.#sent++;
      if (i === 12) {
        if (byte !== 2 && byte !== 30) this.#done = true;
        this.#scheme = byte;
        break;
      }
      if(byte!=="RFB 003.008\n".charCodeAt(i))this.#standardClient=false;
      if(byte!=="RFB 003.889\n".charCodeAt(i))this.#appleClient=false;
      if(!this.#standardClient&&!(this.#applePeer&&this.#appleClient&&this.#received>=12)){
        this.#done = true;
        break;
      }
    }
  }
  server(chunk) {
    if (this.#done) return;
    for (const byte of chunk) {
      const i = this.#received++;
      if (i < 12) {
        if(byte!=="RFB 003.889\n".charCodeAt(i))this.#applePeer=false;
        continue;
      }
      if (i === 12) {
        if (!byte) {
          this.#done = true;
          return;
        }
        this.#challenge = 13 + byte;
        continue;
      }
      const offset = i - this.#challenge;
      if (offset < 0) continue;
      if (!this.#scheme) {
        this.#done = true;
        return;
      }
      // Skip the server's challenge by its wire length only.
      if (this.#scheme === 2) this.#result = 16;
      else if (offset < 4) {
        if (offset === 2) this.#length = byte * 256;
        if (offset === 3) {
          this.#length += byte;
          if (!this.#length) {
            this.#done = true;
            return;
          }
          this.#result = 4 + 2 * this.#length;
        }
        continue;
      }
      const pos = offset - this.#result;
      if (pos < 0) continue;
      if (pos < 4 && byte !== 0) {
        this.#done = true;
        return;
      }
      if (pos === 4 || pos === 5) this.#width = this.#width * 256 + byte;
      if (pos === 6 || pos === 7) this.#height = this.#height * 256 + byte;
      if (pos === 8) {
        this.authenticated =
          this.#width > 0 && this.#height > 0 && [8, 16, 32].includes(byte);
        this.#done = true;
        return;
      }
    }
  }
}

// Only ordered text and pixel scroll controls use the native helper. The binary RFB transport
// must stay usable during the handshake. Authorization belongs to this socket.
export async function orderedInput(ws, active, invoke, cmd) {
  const allowed = () => ws.readyState === 1 &&
    ws.desktopLogin?.authenticated === true && active();
  if (!allowed()) throw Error("Desktop login required");
  let reply;
  try {
    reply = await invoke(cmd.op==="scroll"?{op:"scroll",dx:cmd.dx,dy:cmd.dy}:{ op: cmd.op, text: cmd.text });
  } catch {
    reply = null;
  }
  if (!allowed()) throw Error("Desktop expired");
  return reply;
}
