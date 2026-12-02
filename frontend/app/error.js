'use client';

export default function ErrorPage({ reset }) {
  return (
    <main className="auth-shell">
      <section className="panel">
        <p className="eyebrow">OPSFORGE</p>
        <h1>Something went wrong.</h1>
        <p>Please try loading the workspace again.</p>
        <button onClick={reset}>Try again</button>
      </section>
    </main>
  );
}
