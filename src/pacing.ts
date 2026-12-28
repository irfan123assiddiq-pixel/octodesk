export type Preset = "eco" | "balanced" | "quality";

// Keep the fractional phase across 60, 90, 120 and 144 Hz displays. Never
// repay a long suspension with a stream of overdue presentations.
export class FrameClock {
  private next = 0;
  private period = 0;
  // Sleep only until the next deadline approaches. An early callback
  // must not start a second full idle interval.
  sleepFor(time:number) {
    return this.period>40 ? Math.max(0,this.next-time-20) : 0;
  }
  due(time: number, fps: number) {
    const step = 1000/fps;
    if (step !== this.period || time > this.next + 100) {
      this.period = step;
      this.next = time;
    }
    if (time + .5 < this.next) return;
    const missed = Math.max(0, Math.floor((time + .5 - this.next)/step));
    this.next += (1 + missed)*step;
    return this.next - step;
  }
}

// WebView2 can suspend animation callbacks for a transparent window.
// A single watchdog advances the same clock when the display stops ticking.
export function scheduleFrames(rate:()=>number, frame:(time:number)=>void) {
  const clock = new FrameClock();
  let raf = 0, wake = 0, watchdog = 0, last = performance.now();
  let stopped = false;
  function tick(now:number) {
    const due = clock.due(now, rate());
    if (due !== undefined) frame(due);
  }
  function onFrame(now:number) {
    if (stopped) return;
    last = performance.now();
    tick(now);
    const delay = clock.sleepFor(last);
    if (delay > 0) wake = window.setTimeout(request, delay);
    else request();
  }
  function request() {
    if (!stopped && window.requestAnimationFrame) raf = window.requestAnimationFrame(onFrame);
  }
  function fallback() {
    if (stopped) return;
    const now = performance.now();
    const stalled = now-last > 130;
    if (stalled) tick(now);
    watchdog = window.setTimeout(fallback, stalled ? 1000/rate() : 140);
  }
  request();
  if (window.setTimeout) watchdog = window.setTimeout(fallback,140);
  return () => {
    stopped = true;
    if (raf) window.cancelAnimationFrame(raf);
    if (wake) window.clearTimeout(wake);
    if (watchdog) window.clearTimeout(watchdog);
  };
}

export function summarize(intervals: number[], elapsed: number) {
  const ordered = intervals.slice().sort((a,b)=>a-b);
  const count = ordered.length;
  const percentile = (p:number)=>ordered[Math.ceil(count*p)-1] ?? 0;
  return {fps:count*1000/Math.max(1,elapsed),
    mean:ordered.reduce((a,b)=>a+b,0)/Math.max(1,count), p95:percentile(.95), p99:percentile(.99)};
}

export class Timings {
  private intervals:number[]=[];
  private last=0;
  private since=0;
  uploads=0;
  dropped=0;
  physics=0;
  render=0;
  mask=0;
  ipc=0;
  requests=0;
  rebuilds=0;
  navigation=0;
  steps=0;
  private summary="";
  frame(now:number, fps:number) {
    if (!this.since) this.since=now;
    if (this.last) {
      const gap=now-this.last;
      this.intervals.push(gap);
      this.dropped+=Math.max(0,Math.round(gap*fps/1000)-1);
    }
    this.last=now;
  }
  report(now:number, objects:number) {
    const elapsed=now-this.since;
    if (!this.since || elapsed<1000) return this.summary;
    const {fps,mean,p95,p99}=summarize(this.intervals,elapsed);
    const per=(n:number,count=this.intervals.length)=>(n/Math.max(count,1)).toFixed(2);
    const hz=(n:number)=>(n*1000/elapsed).toFixed(1);
    this.summary=[
      fps.toFixed(1)+" FPS   "+mean.toFixed(1)+" ms avg   "+this.dropped+" missed",
      "Canvas uploads "+hz(this.uploads)+" Hz",
      "P95 "+p95.toFixed(1)+" ms    P99 "+p99.toFixed(1)+" ms",
      "Physics "+per(this.physics,this.steps)+" ms    Draw "+per(this.render)+" ms",
      "Mask "+per(this.mask)+" ms    IPC "+per(this.ipc,this.requests)+" ms @ "+hz(this.requests)+" Hz",
      objects+" objects    Rebuild "+hz(this.rebuilds)+" Hz / "+per(this.navigation,this.rebuilds)+" ms"
    ].join("\n");
    this.intervals.length=0;
    this.since=now;
    this.uploads=this.dropped=this.physics=this.render=this.mask=this.ipc=this.requests=this.rebuilds=this.navigation=this.steps=0;
    return this.summary;
  }
}
