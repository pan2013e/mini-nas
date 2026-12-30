// Offline interoperability experiment only. No I/O or live viewer integration.
// https://github.com/TuringSoftware/Marionette/blob/main/Docs/protocol/apple-screen-sharing.md#touches-0x26
// The caller supplies a single display and normalized coordinates from its canvas.
const coordinate = n => {
  if (!Number.isFinite(n)||n<0||n>1) throw RangeError("outside display");
  return Math.round(n*65535);
};
export class ContactFrames {
  #slots=new Map();
  #display;
  constructor(display){
    if(!Number.isInteger(display)||display<1||display>0xffffffff)throw RangeError("display ID");
    this.#display=display;
  }
  // Each sample includes every live contact. One final sample retains each
  // lifted contact's coordinates and ID, with the two contact flags cleared.
  frame(contacts){
    const next=new Map();
    const occupied=new Set(Array.from(this.#slots.values(),p=>p.slot));
    for(const {id,x,y} of contacts){
      if(!Number.isSafeInteger(id)||next.has(id))throw RangeError("contact ID");
      const slot=this.#slots.get(id)?.slot??[0,1,2,3,4].find(i=>!occupied.has(i));
      if(slot===undefined)throw RangeError("five contact limit including releases");
      occupied.add(slot);
      next.set(id,{slot,x:coordinate(x),y:coordinate(y)});
    }
    const bytes=new Uint8Array(78),v=new DataView(bytes.buffer);
    bytes[0]=0x26;
    v.setUint16(2,74,true);
    v.setUint16(4,1,true);
    v.setUint32(14,this.#display,true);
    v.setUint16(18,58,true);
    bytes.set([9,occupied.size,5],20);
    let offset=23;
    const ordered=Array.from(new Map([...this.#slots,...next])).sort((a,b)=>a[1].slot-b[1].slot);
    for(const [id,p] of ordered){
      bytes[offset]=p.slot|(next.has(id)?0xc0:0);
      v.setUint16(offset+1,p.x,true);
      v.setUint16(offset+3,p.y,true);
      offset+=5;
    }
    this.#slots=next;
    return bytes;
  }
  cancel(){return this.frame([])}
}
