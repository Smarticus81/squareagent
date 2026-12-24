import { useId, useRef } from "react";
import "./service-marks.css";

const integrations = [
  {
    id: "square",
    label: "Square",
    mark: new URL("../../../branding/integrations/Square-brand_white.png", import.meta.url).href,
    title: "Orders and payments",
    detail: "Connect your Square location to take orders by voice. Send a ticket to Square Terminal for checkout, check stock or ask for a sales total.",
    credit: "Square and the Square logo are trademarks of Block, Inc.",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    mark: new URL("../../../branding/integrations/Google_Gemini.png", import.meta.url).href,
    title: "Talk to Nova",
    detail: "Gemini Live lets you interrupt your assistant to change an order. Try it with Nova in the practice bar on the VoyceLab homepage. Practice orders stay separate from your venue.",
    credit: "Google and Gemini are trademarks of Google LLC.",
  },
  {
    id: "openai",
    label: "OpenAI",
    mark: new URL("../../../branding/integrations/OAI_OpenAI_Wordmark_Black.svg", import.meta.url).href,
    title: "Realtime voice",
    detail: "VoyceLab supports OpenAI voice models for your assistant. Choose a voice in the dashboard and decide which tasks your assistant can perform.",
    credit: "The OpenAI name and logo belong to OpenAI.",
  },
] as const;

function ServiceMark({ service }: { service: (typeof integrations)[number] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();
  return (
    <>
      <button type="button" className={`vl-service vl-service-${service.id}`}
        aria-label={`About ${service.label}`} aria-haspopup="dialog"
        onClick={() => dialog.current?.showModal()}>
        <img src={service.mark} alt={service.label} draggable={false} />
        {service.id === "gemini" && <span aria-hidden="true">Google Gemini</span>}
      </button>
      <dialog className="vl-service-info" ref={dialog} aria-labelledby={title} aria-describedby={description}
        onClick={e => { if (e.target === e.currentTarget) dialog.current?.close(); }}>
        <div>
          <button className="vl-service-close" type="button" aria-label="Close integration details" onClick={() => dialog.current?.close()}>
            <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="m4 4 12 12M16 4 4 16" />
            </svg>
          </button>
          <h2 id={title}>{service.label}</h2>
          <p className="vl-service-title">{service.title}</p>
          <p id={description}>{service.detail}</p>
          <small>{service.credit}</small>
        </div>
      </dialog>
    </>
  );
}

/** Compatibility information only. The assistant's actual engine is shown in Settings. */
export function ServiceMarks() {
  return (
    <div className="vl-integrations" role="group" aria-label="VoyceLab integrations">
      <span className="vl-integrations-label" aria-hidden="true">Integrations</span>
      {integrations.map(service => <ServiceMark key={service.id} service={service} />)}
    </div>
  );
}
