// Run only inside the test API container on its private loopback.
const net = require("net");
net
  .createServer((s) => {
    let stage = 0,
      buf = Buffer.alloc(0),
      count = 0;
    const W = 2560,
      H = 1440;
    const header = Buffer.alloc(28);
    header.writeUInt16BE(W, 0);
    header.writeUInt16BE(H, 2);
    header.set([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0, 0, 0], 4);
    header.writeUInt32BE(4, 20);
    header.write("Test", 24);
    s.setNoDelay(true);
    s.on("error", () => {});
    s.write("RFB 003.008\n");
    s.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length) {
        if (stage === 0) {
          if (buf.length < 12) return;
          buf = buf.subarray(12);
          stage++;
          s.write(Buffer.from([1, 2]));
          continue;
        }
        if (stage === 1) {
          buf = buf.subarray(1);
          stage++;
          s.write(Buffer.alloc(16));
          continue;
        }
        if (stage === 2) {
          if (buf.length < 16) return;
          buf = buf.subarray(16);
          stage++;
          s.write(Buffer.alloc(4));
          continue;
        }
        if (stage === 3) {
          buf = buf.subarray(1);
          stage++;
          s.write(header);
          continue;
        }
        const id = buf[0];
        if (id === 2 && buf.length < 4) return;
        const n = {
          0: 20,
          2: 4 + (id === 2 ? buf.readUInt16BE(2) * 4 : 0),
          3: 10,
          4: 8,
          5: 6,
        }[id];
        if (!n) {
          console.log("unexpected msg", id);
          return s.end();
        }
        if (buf.length < n) return;
        const incremental = buf[1] === 1;
        buf = buf.subarray(n);
        if (id !== 3) continue;

        const frame = ++count;
        if (frame > 16 && incremental) continue;
        const w = frame === 1 || frame > 16 ? W : 768,
          h = frame === 1 || frame > 16 ? H : 256;
        const update = Buffer.alloc(16);
        update.writeUInt16BE(1, 2);
        update.writeUInt16BE(w, 8);
        update.writeUInt16BE(h, 10);
        const bytes = Buffer.alloc(
          w * h * 4,
          Buffer.from([(frame * 10) % 256, 90, 40, 0]),
        );
        setTimeout(() => {
          s.write(update.subarray(0, 3));
          s.write(Buffer.concat([update.subarray(3), bytes.subarray(0, 1021)]));
          setTimeout(() => {
            s.write(bytes.subarray(1021));
          }, 25);
        }, 45);
      }
    });
  })
  .listen(5900, "127.0.0.1", () => console.log("ready"));
