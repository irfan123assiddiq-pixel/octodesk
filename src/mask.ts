// Three unsigned 32-bit words per row fit the 80-pixel sprite. Keep two
// buffers so comparison never aliases the previous native mask.
export class SpriteMask {
  private last: number[] = [];
  private next: number[] = [];
  private sent = -Infinity;

  invalidate() { this.sent = -Infinity; }

  update(data:Uint8Array, side:number, now:number) {
    const stride = Math.ceil(side/32);
    const words = this.next;
    words.length = side*stride;
    for (let row=0,i=0;row<side;row++) {
      for (let chunk=0;chunk<stride;chunk++) {
        let bits=0;
        const count=Math.min(32,side-32*chunk);
        for (let bit=0;bit<count;bit++,i++) if (data[i]) bits |= 1<<bit;
        words[row*stride+chunk] = bits>>>0;
      }
    }
    // A low-rate heartbeat keeps the native two-second fail-safe intact.
    if (now-this.sent<900 && words.length===this.last.length &&
        words.every((word,i)=>word===this.last[i])) return;
    this.sent=now;
    this.next=this.last;
    this.last=words;
    return {width:side,height:side,x:side/2,y:side/2,radius:side/2,rows:words};
  }
}
