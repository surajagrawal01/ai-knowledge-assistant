// frontend/src/app/page.tsx
"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiGet } from "@/lib/api";

export default function Home() {
  const [status, setStatus] = useState<"checking" | "connected" | "offline">("checking");
  useEffect(() => {
    apiGet<{ ok: boolean }>("/health")
      .then(() => setStatus("connected"))
      .catch(() => setStatus("offline"));
  }, []);

  return (
    <main className="home-page">
      <section className="home-hero">
        <div className="home-copy">
          <div className="eyebrow">ELECTRONEST SUPPORT</div>
          <h1>Support, with a little more context.</h1>
          <p>Look into customer messages, find company guidance, and keep every decision with your team.</p>
          <div className={`connection-status status-${status}`}>
            <span className="status-dot" />
            <span>{status === "checking" ? "Connecting to support services…" : status === "connected" ? "Support services connected" : "Support service is currently unavailable"}</span>
          </div>
        </div>
      </section>

      <section className="mode-section" aria-labelledby="mode-title">
        <div className="section-heading">
          <div>
            <div className="eyebrow">SUPPORT TOOLS</div>
            <h2 id="mode-title">Start with what you need</h2>
          </div>
          <span className="section-note">Choose a tool to get started.</span>
        </div>
        <div className="mode-cards">
          <Link href="/triage" className="home-mode-card triage-card">
            <span className="mode-card-kicker">01 · CUSTOMER MESSAGES</span>
            <span className="mode-card-title">Ticket triage</span>
            <span className="mode-card-description">Review the issue, check relevant customer and order details, and decide on the next step.</span>
            <span className="mode-card-cta">Open triage <span aria-hidden="true">→</span></span>
          </Link>
          <Link href="/knowledge" className="home-mode-card knowledge-card">
            <span className="mode-card-kicker">02 · POLICIES &amp; PRODUCTS</span>
            <span className="mode-card-title">Policy knowledge</span>
            <span className="mode-card-description">Ask a question in everyday language and check the answer against its source.</span>
            <span className="mode-card-cta">Ask a question <span aria-hidden="true">→</span></span>
          </Link>
        </div>
      </section>
    </main>
  );
}