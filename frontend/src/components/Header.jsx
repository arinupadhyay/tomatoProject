import { Link } from 'react-router-dom';

export default function Header() {
  return (
    <header className="app-header">
      <Link to="/" className="brand-link">
        Tomato
      </Link>
    </header>
  );
}
