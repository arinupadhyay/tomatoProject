import { Link } from 'react-router-dom';

export default function NotFoundPage() {
  return (
    <section className="hero-card" aria-labelledby="not-found-title">
      <h1 id="not-found-title" className="hero-title">
        404
      </h1>
      <p className="hero-subtitle">
        Page not found. <Link to="/">Return to Tomato home</Link>.
      </p>
    </section>
  );
}
