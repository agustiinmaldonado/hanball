(() => {
  for (const storage of ['localStorage', 'sessionStorage']) {
    try {
      for (const key of ['handball_admin', 'handball_attempts', 'handball_lockout']) {
        window[storage].removeItem(key);
      }
    } catch {
      // Access still works when browser storage is restricted.
    }
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
  }
  window.addEventListener('pageshow', event => {
    if (event.persisted) window.location.reload();
  });

  const form = document.getElementById('access-form');
  if (!form) return;

  const password = document.getElementById('password');
  const toggle = document.getElementById('show-password');
  const error = document.getElementById('access-error');
  const submit = form.querySelector('[type="submit"]');

  toggle.addEventListener('click', () => {
    const show = password.type === 'password';
    password.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'Ocultar' : 'Mostrar';
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    error.textContent = '';
    let signedIn = false;
    try {
      const response = await fetch('/api/access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: password.value }),
        cache: 'no-store'
      });
      if (response.status === 204) {
        signedIn = true;
        password.value = '';
        window.location.reload();
      } else if (response.status === 401) {
        error.textContent = 'Contraseña incorrecta.';
        password.select();
        password.focus();
      } else if (response.status === 429) {
        error.textContent = 'Demasiados intentos. Volvé a intentarlo en unos minutos.';
      } else if (response.status === 503 && (await response.json().catch(() => null))?.code === 'AUTH_NOT_CONFIGURED') {
        error.textContent = 'El acceso todavía no está configurado. Comuníquese con el administrador.';
      } else {
        error.textContent = 'El servicio de acceso no está disponible en este momento.';
      }
    } catch {
      error.textContent = 'No se pudo conectar. Se requiere conexión para ingresar.';
    } finally {
      if (!signedIn) submit.disabled = false;
    }
  });
})();
