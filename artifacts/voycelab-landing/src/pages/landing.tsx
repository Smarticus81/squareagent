import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { ArrowDown, ArrowRight, ArrowUpRight, AudioLines, Mic, Play, Square, Volume2, VolumeX, X } from "lucide-react";
import { useVoycelabDemoRealtime } from "@/hooks/use-voycelab-demo-realtime";
import { useTide } from "@/hooks/use-tide";
import { Horizon, Presence } from "@/components/presence";

const lights = ["dawn", "lagoon", "sunset"];
const phrases = [
  { label: "Orders", question: "Two iced lattes, please.", answer: "Two iced lattes. That’s $12.", result: "Open ticket", items: [["2 × Iced latte","$12.00"],["Total","$12.00"]] },
  { label: "Inventory", question: "How much oat milk is left?", answer: "Six cartons left. That’s two below your usual minimum.", result: "Stock check", items: [["Oat milk","6 cartons"],["Minimum","8 cartons"]] },
  { label: "Sales", question: "How did we do today?", answer: "You took $2,840 across 142 orders. The latte was your bestseller.", result: "Daily summary", items: [["Orders","142"],["Average ticket","$20.00"],["Sales","$2,840.00"]] },
];

function Walkthrough() {
  const [index, setIndex] = useState(0);
  const example = phrases[index];
  return (
    <section id="how-it-works" className="tide-tour" aria-labelledby="tour-title">
      <div className="tour-inner">
        <div>
          <p className="tide-cap">How it works</p>
          <h2 id="tour-title">A shift <em>with Nova.</em></h2>
          <p className="tour-intro">Choose a request to see how your assistant works with Square.</p>
          <div className="tour-choices">
            {phrases.map(({label,question},n) => <button key={label} aria-pressed={index === n} onClick={() => setIndex(n)}>
              <span>0{n+1}</span>{question}<ArrowUpRight size={19} />
            </button>)}
          </div>
        </div>
        <div className="tour-paper" aria-live="polite" data-light={lights[index]}>
          <Presence state="ready" label="Nova" size={78} waves />
          <div className="tour-answer" key={index}>
            <p>“{example.answer}”</p>
            <div className="ticket">
              <p className="tide-cap">{example.result} · Example</p>
              {example.items.map(([name,value]) => <div className="lx-ticket-row" key={name}><span>{name}</span><span>{value}</span></div>)}
            </div>
          </div>
        </div>
      </div>
      <div className="tour-end">
        <h2>Give your venue <em>a voice.</em></h2>
        <Link href="/signup" className="vl-btn-primary">Create your assistant <ArrowRight size={16}/></Link>
        <p>14 days free · No card required</p>
      </div>
    </section>
  );
}

export default function Landing() {
  const demo = useVoycelabDemoRealtime();
  const tide = useTide();
  const [light, setLight] = useState(0);
  const [showDemo, setShowDemo] = useState(false);
  const [ending, setEnding] = useState(false);
  const [offscreen, setOffscreen] = useState(false);
  const startRef = useRef<HTMLButtonElement>(null);
  const stopRef = useRef<HTMLButtonElement>(null);
  const lastAgent = [...demo.conversation].reverse().find(m => m.role === "agent")?.content;
  const lastUser = [...demo.conversation].reverse().find(m => m.role === "user")?.content;
  useEffect(() => {
    if (window.location.hash === "#how-it-works") document.getElementById("how-it-works")?.scrollIntoView();
  }, []);
  useEffect(() => {
    if (!showDemo || !stopRef.current) return;
    stopRef.current.focus({preventScroll:true});
    const observer = new IntersectionObserver(([entry]) => setOffscreen(!entry.isIntersecting), {rootMargin:"-80px 0px 0px"});
    observer.observe(stopRef.current);
    return () => observer.disconnect();
  }, [showDemo]);

  function begin() {
    tide.stop();
    demo.clearConversation();
    setShowDemo(true);
    void demo.connect();
  }
  async function end() {
    if (ending) return;
    setEnding(true);
    await demo.disconnect();
    setShowDemo(false);
    setEnding(false);
    requestAnimationFrame(() => startRef.current?.focus({preventScroll:true}));
  }
  const status = {idle:"Conversation ended", connecting:"Connecting…", speaking:"Nova is speaking", listening:"I’m listening.", thinking:"One moment…", error:"Let’s try again."}[demo.agentState];
  return (
    <div className="vl-landing">
      <section className={`tidal-hero ${showDemo ? "demo-open" : ""}`} data-light={lights[light]} aria-labelledby="hero-title">
        <Horizon />
        <div className="tidal-stage">
          {!showDemo ? <div className="tidal-copy" key="intro">
            <p className="tide-cap"><i/>Voice AI for hospitality</p>
            <h1 id="hero-title">Run the room.<br/><em>Just speak.</em></h1>
            <p className="tidal-sub">Take orders, check stock, and track sales in Square without taking your eyes off your guests.</p>
            <div className="tidal-actions">
              <button ref={startRef} className="vl-btn-primary" onClick={begin}><AudioLines size={20}/>Talk to Nova</button>
              <a href="#how-it-works" className="tour-link"><span><Play size={13} fill="currentColor"/></span>See how it works</a>
            </div>
          </div> : <div className="tidal-copy demo-copy" key="demo">
            <p className="tide-cap"><i/>Nova · Demo bar</p>
            <h1 id="hero-title" role="status">{status}</h1>
            {demo.error ? <p role="alert" className="tidal-sub">{/permission|microphone|device|mediaDevices|notallowed/i.test(demo.error) ? "Allow microphone access in your browser to talk to Nova." : "Voice is unavailable right now. Try again or explore an example below."}</p> :
              <div aria-live="polite" className="demo-transcript">
                <p>{demo.partialTranscript || lastUser}</p><p>{lastAgent || "Try saying “Two Old Fashioneds, please.”"}</p>
              </div>}
            {demo.order.length > 0 && <div className="demo-items">
              {demo.order.map(item => <div key={item.name} className="lx-ticket-row"><span>{item.quantity} × {item.name}</span><span>${(item.price * item.quantity).toFixed(2)}</span></div>)}
              <div className="lx-ticket-row"><strong>Demo total</strong><strong>${demo.orderTotal.toFixed(2)}</strong></div>
            </div>}
            <div className="tidal-actions">
              <button ref={stopRef} className="vl-btn-primary" disabled={ending} onClick={end}>{demo.isLive ? <><Square size={12} fill="currentColor"/>End conversation</> : <><X size={16}/>Close demo</>}</button>
              {!demo.isLive && <button className="tour-link" onClick={begin}><Mic size={16}/>Try again</button>}
              {demo.agentState === "speaking" && <button className="tour-link" onClick={demo.interrupt}>Interrupt</button>}
            </div>
            <p className="mt-5 text-[13px]">Practice only. No orders reach your venue.</p>
          </div>}
          <div className="tidal-center">
            <Presence waves state={demo.agentState === "idle" ? "ready" : demo.agentState} stream={demo.agentState === "listening" ? demo.microphone : demo.agentState === "speaking" ? demo.assistantStream : null}
              label={!demo.isLive ? "Start a voice demo with Nova" : demo.agentState === "speaking" ? "Interrupt Nova" : "End voice demo"}
              onClick={!demo.isLive ? begin : demo.agentState === "speaking" ? demo.interrupt : end} />
          </div>
        </div>
        <div className="tidal-foot">
          <button className="sound-switch" onClick={tide.toggle} aria-pressed={tide.playing} disabled={showDemo} aria-label="Ambient sound">
            {tide.playing ? <Volume2 size={17}/> : <VolumeX size={17}/>} Sound {tide.playing ? "on" : "off"}
          </button>
          <a href="#how-it-works" className="tide-down" aria-label="Scroll to examples"><ArrowDown size={19}/></a>
          <div className="light-pick" role="group" aria-label="Atmosphere">
            <span key={light}>{lights[light]}</span>
            {lights.map((mode,i) => <button key={mode} className={mode} onClick={() => setLight(i)} aria-label={mode + " light"} aria-pressed={light===i}><i/></button>)}
          </div>
        </div>
      </section>
      {demo.isLive && offscreen && <button className="vl-btn-primary end-floating" onClick={end} disabled={ending}>
        <Square size={12} fill="currentColor"/> End conversation
      </button>}
      <Walkthrough />
    </div>
  );
}
