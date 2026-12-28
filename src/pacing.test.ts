import { expect, it, vi } from "vitest";
import { FrameClock, scheduleFrames, summarize } from "./pacing";
import { SpriteMask } from "./mask";

it.each([60,90,120,144,165])("holds the phase at %i Hz across runtime preset changes", hz=>{
  const clock=new FrameClock();
  for(const [second,fps] of [60,30,10,60].entries()){
    const frames:number[]=[];
    for(let i=0;i<hz;i++){
      const due=clock.due(1000*(second+i/hz),fps);
      if (due!==undefined) frames.push(due);
    }
    expect(frames).toHaveLength(fps);
    expect(frames[1]-frames[0]).toBeCloseTo(1000/fps);
  }
});

it("waits only the remaining time after an early idle wake",()=>{
  const clock=new FrameClock();
  for(const fps of [10,15]){
    const period=1000/fps;
    expect(clock.due(1000,fps)).toBeCloseTo(1000);
    expect(clock.sleepFor(1000)).toBeCloseTo(period-20);
    expect(clock.due(1000+period-8,fps)).toBeUndefined();
    expect(clock.sleepFor(1000+period-8)).toBe(0);
    expect(clock.due(1000+period+2,fps)).toBeCloseTo(1000+period);
  }
});

it("drops old deadlines after throttling and cannot replay missed frames",()=>{
  const clock=new FrameClock();
  clock.due(0,60);
  expect(clock.due(6500,60)).toBe(6500);
  expect(clock.due(6501,60)).toBeUndefined();
  expect(clock.due(6517,60)).toBeCloseTo(6500+1000/60);
});

it("uses one fallback clock when WebView stops callbacks and cancels both paths on pause",()=>{
  vi.useFakeTimers();
  try {
    const draws:number[]=[];
    let raf!:FrameRequestCallback;
    const cancel=vi.fn();
    vi.stubGlobal("window",{
      requestAnimationFrame:(callback:FrameRequestCallback)=>{raf=callback;return 7;},
      cancelAnimationFrame:cancel,setTimeout,clearTimeout,
    });
    const stop=scheduleFrames(()=>60,t=>draws.push(t));
    vi.advanceTimersByTime(245);
    expect(draws.length).toBeGreaterThan(3);
    const n=draws.length;
    raf(performance.now());
    expect(draws.length).toBeLessThanOrEqual(n+1);
    stop();
    expect(cancel).toHaveBeenCalledWith(7);
    const paused=draws.length;
    vi.advanceTimersByTime(500);
    raf(performance.now());
    expect(draws).toHaveLength(paused);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("reports percentile tails without altering the frame samples",()=>{
  const frames=[100,...Array(94).fill(15),...Array(5).fill(30)];
  expect(summarize(frames,2000)).toEqual({fps:50,mean:16.6,p95:30,p99:30});
  expect(frames[0]).toBe(100);
});

it("suppresses repeated hit masks, preserves bits across words and refreshes before native expiry",()=>{
  const mask=new SpriteMask();
  const data=new Uint8Array(80*80);
  for (const col of [0,31,32,63,64,79]) data[col]=1;
  const first=mask.update(data,80,10)!;
  expect(first.rows.slice(0,3)).toEqual([2147483649,2147483649,32769]);
  expect(mask.update(data,80,250)).toBeUndefined();
  expect(mask.update(data,80,950)).toEqual(first);
  data[79]=0;
  expect(mask.update(data,80,951)?.rows[2]).toBe(1);
  mask.invalidate();
  expect(mask.update(data,80,952)).toBeDefined();
});
