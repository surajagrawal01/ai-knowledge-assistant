"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

const modes = [
    { href: "/triage", label: "Ticket triage" },
    { href: "/knowledge", label: "Policy knowledge" },
];

export function AppShell({ children }: { children: ReactNode }) {
    const pathname = usePathname();

    return (
        <div className="app-shell">
            <header className="app-header">
                <Link href="/" className="brand" aria-label="ElectroNest Support home">
                    <span className="brand-mark" aria-hidden="true">e</span>
                    <span className="brand-name">ElectroNest <span>support</span></span>
                </Link>

                <nav className="mode-switch" aria-label="Choose support mode">
                    {modes.map((mode) => {
                        const active = pathname === mode.href;
                        return (
                            <Link
                                key={mode.href}
                                href={mode.href}
                                aria-current={active ? "page" : undefined}
                                className={`mode-link${active ? " is-active" : ""}`}
                            >
                                {mode.label}
                            </Link>
                        );
                    })}
                </nav>

                <div className="header-actions">
                    <Link href="/about" className={`about-link${pathname === "/about" ? " is-active" : ""}`}>
                        What we built
                    </Link>
                </div>
            </header>

            <div className="app-content">{children}</div>

            <footer className="app-footer">
                <span>ElectroNest Support</span>
                <span>
                    <Link href="/about">How this helps the support team</Link>
                    <span className="footer-divider">·</span>
                    Helpful answers, with a human in the loop.
                </span>
            </footer>
        </div>
    );
}
