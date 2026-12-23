import { cn } from "@/lib/utils";

const VOYCELAB_LOGO_SRC = "/brand/voycelab-logo.png";

interface LogoProps {
  className?: string;
  iconOnly?: boolean;
  size?: "sm" | "md" | "lg" | "xl";
  variant?: "dark" | "light" | "mono";
  /** Deprecated — tagline has been removed from the lockup. */
  withTagline?: boolean;
  /** Deprecated — kept for prop-compat with existing call sites. */
  hideTaglineOnMobile?: boolean;
}

export function LogoMark({
  size = 32,
  className,
}: {
  size?: number;
  variant?: "dark" | "light" | "mono";
  className?: string;
}) {
  return (
    <img
      src={VOYCELAB_LOGO_SRC}
      alt=""
      className={cn("block select-none", className)}
      width={size}
      height={size}
      aria-hidden="true"
      style={{ width: size, height: size, objectFit: "contain" }}
    />
  );
}

export function Logo({ className, iconOnly = false, size = "md", variant = "dark" }: LogoProps) {
  const dim = { sm: 34, md: 46, lg: 72, xl: 110 }[size];
  if (iconOnly) return <LogoMark size={dim} variant={variant} className={className} />;
  return (
    <img
      src={VOYCELAB_LOGO_SRC}
      alt="VoyceLab"
      className={cn("block select-none", className)}
      width={dim}
      height={dim}
      style={{ width: dim, height: dim, objectFit: "contain" }}
    />
  );
}

export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn("tide-logo", className)}>
      <svg aria-hidden="true" viewBox="0 0 38 34" width="37" height="34" fill="none" stroke="currentColor" strokeWidth="3.7" strokeLinecap="round">
        <path d="M3 15v5M9.4 9v16M15.8 4v26M22.2 9v16M28.6 5v15M35 9v4"/>
      </svg>
      VoyceLab
    </span>
  );
}
