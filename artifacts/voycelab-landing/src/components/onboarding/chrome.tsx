import { Link } from "wouter";
import { ArrowLeft } from "lucide-react";

export function OnboardingChrome({ progress, stepLabel, canGoBack, onBack }: {
  progress: number;
  stepLabel: string;
  canGoBack: boolean;
  onBack: () => void;
}) {
  const percent = Math.round(progress * 100);
  return (
    <header className="guide-nav">
      {canGoBack ? <button onClick={onBack} aria-label="Go back"><ArrowLeft size={16}/> Back</button>
        : <Link href="/assistants"><ArrowLeft size={16}/> Exit</Link>}
      <div role="progressbar" aria-label={stepLabel} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
        <span aria-live="polite">{stepLabel}</span>
        <div><i style={{width: percent + "%"}}/></div>
      </div>
      <Link href="/assistants">Finish later</Link>
    </header>
  );
}
