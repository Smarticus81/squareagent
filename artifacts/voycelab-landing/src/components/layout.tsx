import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { ArrowUpRight, Menu, X } from "lucide-react";
import { useAuth, useLogout } from "@/hooks/use-auth";
import { Wordmark } from "./logo";

const APP_NAV = [
  { href: "/assistants", label: "Assistants" },
  { href: "/services", label: "Connections" },
  { href: "/settings", label: "Account" },
];
const PUBLIC_NAV = [
  { href: "/", label: "Overview" },
  { href: "/#how-it-works", label: "How it works" },
  { href: "/pricing", label: "Pricing" },
];

export function AmbientBackdrop() {
  return <div className="vl-premium-backdrop" aria-hidden="true" />;
}

export function Layout({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const { data: auth, isLoading } = useAuth();
  const logout = useLogout();
  const [mobileOpen, setMobileOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [scrolled, setScrolled] = useState(window.scrollY > 32);
  const signedIn = Boolean(auth?.user);
  const admin = auth?.isAdmin ?? auth?.user?.isAdmin;
  const nav = signedIn ? (admin ? [...APP_NAV, {href:"/autonomy",label:"Mission Control"}] : APP_NAV) : PUBLIC_NAV;
  const isAuthPage = ["/login","/signup","/onboarding"].includes(location);
  const immersive = ["/", "/assistants", "/agents"].includes(location);

  useLayoutEffect(() => {
    setMobileOpen(false);
    if (!window.location.hash) window.scrollTo({top: 0, behavior: "instant"});
  }, [location]);
  useEffect(() => {
    const update = () => setScrolled(window.scrollY > 32);
    update();
    window.addEventListener("scroll", update, {passive:true});
    return () => window.removeEventListener("scroll", update);
  }, []);
  useEffect(() => {
    if (!mobileOpen) return;
    function close(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setMobileOpen(false);
        trigger.current?.focus();
      }
    }
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [mobileOpen]);

  const links = nav.map(({href,label}) => {
    const current = location === href || location.startsWith(href + "/");
    const props = {
      href, className: "tide-link", onClick: () => {
        setMobileOpen(false);
        if (href === location) window.scrollTo({top:0});
      },
      "aria-current": current ? "page" as const : undefined,
    };
    return href.includes("#") ? <a key={href} {...props}>{label}</a> :
      <Link key={href} {...props}>{label}</Link>;
  });
  const actions = !isLoading && (signedIn ?
    <button type="button" className="tide-link" onClick={() => logout.mutate()}>{logout.isPending ? "Signing out…" : "Sign out"}</button>
    : <>
      <Link href="/login" className="tide-link">Sign in</Link>
      <Link href="/signup" className="vl-btn-primary">Get started <ArrowUpRight size={16}/></Link>
    </>);

  return (
    <div className="vl-app-shell relative flex min-h-screen flex-col">
      <AmbientBackdrop />
      <a href="#main-content" className="zen-skip vl-btn-primary">Skip to content</a>
      {!isAuthPage && <header className={`tide-header ${scrolled || mobileOpen ? "floating" : ""}`}>
        <div className="tide-bar">
          <Link href={signedIn ? "/assistants" : "/"} onClick={() => { setMobileOpen(false); window.scrollTo({top:0}); }}><Wordmark /></Link>
          <nav className="tide-desktop" aria-label="Primary">{links}</nav>
          <div className="tide-desktop">{actions}</div>
          <button ref={trigger} className="tide-trigger" aria-label="Toggle menu" aria-expanded={mobileOpen} aria-controls="tide-mobile" onClick={() => setMobileOpen(v=>!v)}>
            {mobileOpen ? <X size={21}/> : <Menu size={22}/>}
          </button>
        </div>
        {mobileOpen && <>
          <button aria-label="Close menu" className="tide-shade" onClick={() => setMobileOpen(false)}/>
          <nav className="tide-mobile" id="tide-mobile" aria-label="Mobile navigation">{links}{actions}</nav>
        </>}
      </header>}
      <main id="main-content" tabIndex={-1} key={location} className={`tide-route flex flex-1 flex-col ${isAuthPage || immersive ? "" : "pt-20"}`}>{children}</main>
      {!isAuthPage && !signedIn && <footer className="vl-footer border-t">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-4 px-6 py-9 text-[13px]">
          <span>© {new Date().getFullYear()} VoyceLab</span>
          <div className="flex gap-6"><Link href="/pricing">Pricing</Link><Link href="/login">Sign in</Link></div>
        </div>
      </footer>}
    </div>
  );
}
