import Link from "next/link";

const benefits = [
    {
        number: "01",
        title: "Less time searching",
        description: "Triage gathers relevant customer and order details for review, while policy knowledge helps staff find guidance without searching through documents by hand.",
    },
    {
        number: "02",
        title: "More consistent answers",
        description: "The team can work from the same company records and support documents instead of relying on memory or whoever happens to be nearby.",
    },
    {
        number: "03",
        title: "Fewer avoidable mistakes",
        description: "The assistant checks the details it can, flags uncertainty, and helps catch issues like duplicate tickets before a person acts.",
    },
    {
        number: "04",
        title: "A gentler learning curve",
        description: "Newer teammates can look up how a policy applies without feeling they need to know every document by heart.",
    },
];

export default function AboutPage() {
    return (
        <main className="tool-page about-page">
            <header className="about-hero">
                <div className="eyebrow">About this support tool</div>
                <h1>Good support should feel human.<br /><span>Getting there can be easier.</span></h1>
                <p>
                    We built a practical assistant for ElectroNest&apos;s support team. It helps with the
                    research and repeat work around a customer question, so the person helping can focus
                    on making the right call.
                </p>
                <div className="about-note">
                    <span className="about-note-label">In short</span>
                    <p><strong>Think of it as a capable teammate, not an autopilot.</strong> It gathers useful details and shows what it found. A support person stays in charge.</p>
                </div>
            </header>

            <section className="about-section" aria-labelledby="today-title">
                <div className="about-section-heading">
                    <span className="eyebrow">What the team can do today</span>
                    <h2 id="today-title">Two everyday jobs, made a little lighter.</h2>
                </div>
                <div className="about-feature-grid">
                    <article className="about-feature-card">
                        <span className="about-card-kicker">Customer messages</span>
                        <h3>Make sense of the message</h3>
                        <p>
                            Ticket triage helps pull out the customer&apos;s issue, check relevant records,
                            and prepare a suggested next step and reply. The team can review what was
                            checked before deciding what to do.
                        </p>
                        <Link href="/triage" className="about-card-link">See ticket triage <span aria-hidden="true">→</span></Link>
                    </article>
                    <article className="about-feature-card">
                        <span className="about-card-kicker">Policy questions</span>
                        <h3>Find guidance you can check</h3>
                        <p>
                            Policy knowledge lets staff ask in everyday language and get an answer
                            linked to the source material, making it easier to verify details before
                            replying to a customer.
                        </p>
                        <Link href="/knowledge" className="about-card-link knowledge-link">Explore policy knowledge <span aria-hidden="true">→</span></Link>
                    </article>
                </div>
            </section>

            <section className="about-section benefit-section" aria-labelledby="benefits-title">
                <div className="about-section-heading">
                    <span className="eyebrow">Why it helps</span>
                    <h2 id="benefits-title">A better day for the team—and the customer.</h2>
                    <p>It is not about replacing good support. It is about giving people a clearer starting point.</p>
                </div>
                <div className="benefit-grid">
                    {benefits.map((benefit) => (
                        <article key={benefit.number} className="benefit-card">
                            <span className="benefit-number">{benefit.number}</span>
                            <div>
                                <h3>{benefit.title}</h3>
                                <p>{benefit.description}</p>
                            </div>
                        </article>
                    ))}
                </div>
            </section>

            <section className="about-section about-workflow" aria-labelledby="workflow-title">
                <div className="about-section-heading">
                    <span className="eyebrow">How it works</span>
                    <h2 id="workflow-title">Gather. Check. Decide.</h2>
                </div>
                <div className="workflow-steps">
                    <div className="workflow-step">
                        <span>01</span>
                        <div><h3>Gather the context</h3><p>The assistant helps organize what the customer said and what might be relevant.</p></div>
                    </div>
                    <div className="workflow-step">
                        <span>02</span>
                        <div><h3>Check the details</h3><p>It looks to company records or policy sources, and makes those checks visible.</p></div>
                    </div>
                    <div className="workflow-step">
                        <span>03</span>
                        <div><h3>Let a person decide</h3><p>A teammate reviews the suggestion. Ticket creation still needs their approval.</p></div>
                    </div>
                </div>
            </section>

            <section className="about-trust">
                <div>
                    <span className="eyebrow">What stays important</span>
                    <h2>Helpful, without taking the human out of it.</h2>
                </div>
                <ul>
                    <li><span>✓</span> The assistant supports staff; customers do not chat with it directly.</li>
                    <li><span>✓</span> A suggested ticket is not created until a person approves it.</li>
                    <li><span>✓</span> Policy answers show their sources so staff can check them.</li>
                    <li><span>✓</span> When the assistant is unsure, the team can use its own judgment.</li>
                </ul>
            </section>

            <section className="about-next">
                <span className="eyebrow">Looking ahead</span>
                <p>
                    The longer-term opportunity is to bring customer context and company guidance
                    together in one place. That could mean fewer handoffs between tools and more
                    informed support—but the person helping the customer remains central.
                </p>
            </section>
        </main>
    );
}
