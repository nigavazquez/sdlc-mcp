import { useEffect } from 'react';
import { buttonClass } from '../ui';
import { documentTitle } from '../shell/titles';
import '../shell/shell.css';

export function Login() {
  useEffect(() => {
    document.title = documentTitle('Entrar');
  }, []);
  return (
    <main className="login">
      <div className="login-box card">
        <div className="brand">
          <i aria-hidden="true" />
          SDLC Admin
        </div>
        <h1 style={{ fontSize: 24 }}>Entrar</h1>
        <p className="muted">
          Acá se administran los workspaces, la gente y las herramientas del servidor SDLC. Entrá
          con tu cuenta de Google.
        </p>
        <a
          className={buttonClass('primary')}
          href="/oauth/authorize?mode=admin"
          style={{ width: '100%' }}
        >
          Entrar con Google
        </a>
      </div>
    </main>
  );
}
