import { Link } from "wouter";
import { ArrowRight, AudioLines, Check, Mic, Square, ShieldCheck } from "lucide-react";
import { useVoycelabDemoRealtime, type DemoAgentState } from "@/hooks/use-voycelab-demo-realtime";
import { Presence, type PresenceState } from "@/components/presence";

const presenceState = (state: DemoAgentState): PresenceState =>
  (["connecting", "listening", "thinking", "speaking", "error"].includes(state) ? state as PresenceState : "ready");

export default function Landing() {
  const demo = useVoycelabDemoRealtime();
  const busy = demo.agentState === "connecting";
  const lastAgent = [...demo.conversation].reverse().find(m => m.role !== "user")?.content;
  const lastUser = [...demo.conversation].reverse().find(m => m.role === "user")?.content;
  const status = busy ? "Connecting" : demo.agentState === "listening" ? "Listening to you" : demo.agentState === "speaking" ? "Nova is speaking" : demo.agentState === "thinking" ? "Taking care of it" : demo.agentState === "error" ? "Let's try again" : "A little space to try it";
  function toggleDemo() { if (!busy) void (demo.isLive ? demo.disconnect() : demo.connect()); }
  return (
    <div className="vl-landing">
      <section className="zen-hero" aria-labelledby="hero-title">
        <div className="vl-rise"><span className="vl-chip"><span className="h-1.5 w-1.5 rounded-full bg-vl-success" /> More presence. Less screen.</span></div>
        <h1 id="hero-title" className="vl-display vl-rise mx-auto mt-7 max-w-3xl text-[clamp(2.8rem,6.5vw,5.4rem)]" style={{ animationDelay: "60ms" }}>A quieter way<br />to <em>run the room.</em></h1>
        <p className="vl-rise mx-auto mt-6 max-w-[400px] text-[15px] leading-7 text-vl-ink-muted" style={{ animationDelay: "120ms" }}>Your voice. A capable assistant. Orders, stock and the day's numbers, handled in the flow of service.</p>
        <div className="vl-rise mt-7 flex flex-wrap items-center justify-center gap-3" style={{ animationDelay: "180ms" }}>
          <Link href="/signup" className="vl-btn-primary">Find your flow <ArrowRight size={15} /></Link>
          <a href="#voice-space" className="vl-btn-ghost">Meet your assistant <AudioLines size={16} /></a>
        </div>
        <p className="mt-4 text-[11px] text-vl-ink-muted">14 days on us · no card needed</p>

        <div id="voice-space" className="zen-voice-space vl-rise" style={{ animationDelay: "240ms" }}>
          <div className="zen-space-top"><span className="flex items-center gap-2"><AudioLines size={15} /> THE VOICE SPACE</span><span className="flex items-center gap-1.5"><span className="h-1.5 w-1.5 rounded-full bg-vl-success" /> Demo venue</span></div>
          <div className="zen-demo-stage">
            <div className="zen-demo-presence">
              <Presence state={presenceState(demo.agentState)} stream={demo.assistantStream} size={154} label={busy ? "Connecting to Nova" : demo.isLive ? "End conversation with Nova" : "Start a conversation with Nova"} onClick={toggleDemo} />
              <span className="zen-demo-status" role="status"><i />{status}</span>
            </div>
            <div className="zen-demo-copy">
              <p className="vl-eyebrow">Meet Nova</p>
              <h2 className="mt-3 text-[26px] font-normal tracking-[-.04em]">Say it naturally.</h2>
              <p className="mt-3 text-[13px] leading-6 text-vl-ink-muted">Tap the light and try a real conversation in our demo bar.</p>
              <div className="mt-5">
                <p className="zen-example">“Two Old Fashioneds, please.”</p>
                <p className="zen-example">“What are we running low on?”</p>
              </div>
              <button type="button" className={demo.isLive ? "vl-btn-outline mt-3" : "vl-btn-primary mt-3"} onClick={toggleDemo} disabled={busy}>
                {demo.isLive ? <Square size={12} /> : <Mic size={14} />}{busy ? "Connecting…" : demo.isLive ? "End conversation" : "Try a conversation"}
              </button>
            </div>
          </div>
          {(lastUser || lastAgent || demo.partialTranscript || demo.error) && <div className="mx-auto mb-6 max-w-xl space-y-2 border-t pt-5" style={{ borderColor: "var(--vl-line)" }} aria-live="polite">
            {(demo.partialTranscript || lastUser) && <p className="text-[13px] text-vl-ink-muted">{demo.partialTranscript || lastUser}</p>}
            {lastAgent && <p className="text-[18px] leading-7">{lastAgent}</p>}
            {demo.error && <p role="alert" className="text-[13px] text-vl-danger">{demo.error}</p>}
          </div>}
          {demo.order.length > 0 && <div className="mx-auto mb-5 max-w-sm rounded-2xl bg-white p-5 text-left">
            <p className="vl-eyebrow mb-3">Your demo ticket</p>
            {demo.order.map(item => <div key={item.name} className="lx-ticket-row"><span>{item.quantity} × {item.name}</span><span>${(item.price * item.quantity).toFixed(2)}</span></div>)}
            <div className="mt-3 flex justify-between text-[14px]"><span>Total</span><strong>${demo.orderTotal.toFixed(2)}</strong></div>
          </div>}
          <div className="zen-bottom-note"><ShieldCheck size={13} /> A practice space. Your real venue stays untouched.</div>
        </div>
        <p className="mt-8 flex items-center justify-center gap-2 text-[12px] text-vl-ink-muted"><span className="inline-grid h-4 w-4 place-items-center rounded-[4px] border border-current"><span className="h-1.5 w-1.5 rounded-[1px] border border-current" /></span> Made to work with Square</p>
      </section>

      <section className="zen-section" id="how-it-works" aria-labelledby="flow-title">
        <div className="zen-section-heading">
          <div><p className="vl-eyebrow mb-4">Less between you and your work</p><h2 id="flow-title" className="vl-section-heading">Stay with your people.<br /><em>We'll handle the details.</em></h2></div>
          <p className="max-w-sm text-[14px] leading-7 text-vl-ink-muted">From the first order to the last count, your assistant works with the systems you already use. Just ask, check, and carry on.</p>
        </div>
        {[
          ["01", "Make a little introduction.", "Name your assistant. Choose a voice that feels at home, and connect your Square venue."],
          ["02", "Speak in your own words.", "Build a ticket, check stock, or ask how the night is going. Interrupt and correct naturally."],
          ["03", "Keep the room moving.", "See what happened at a glance. Review important actions before they go through. Stay in control."],
        ].map(([number, title, copy]) => <div className="zen-step" key={number}><span className="zen-step-num">{number}</span><h3 className="text-[21px] font-normal tracking-tight">{title}</h3><p className="text-[14px] leading-7 text-vl-ink-muted">{copy}</p></div>)}
      </section>

      <section className="mx-5 mb-10 rounded-[32px] bg-[#EAF0E4] px-6 py-20 text-center sm:mx-8">
        <p className="vl-eyebrow">Room to breathe</p><h2 className="vl-section-heading mx-auto mt-5 max-w-xl">Good service starts<br />with being present.</h2>
        <p className="mx-auto mt-5 max-w-sm text-[14px] leading-7 text-vl-ink-muted">Bring a little ease to your next shift. Your assistant is ready when you are.</p>
        <Link href="/signup" className="vl-btn-primary mt-7">Create your assistant <ArrowRight size={15} /></Link>
        <p className="mt-5 flex items-center justify-center gap-2 text-[11px] text-vl-ink-muted"><Check size={12} /> No new hardware. Any phone, tablet or browser.</p>
      </section>
    </div>
  );
}
