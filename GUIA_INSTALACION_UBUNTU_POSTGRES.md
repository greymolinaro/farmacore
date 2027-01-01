# Guía Completa de Instalación y Configuración de FarmaCore + PostgreSQL en Ubuntu + Firebase Auth (Google)

Esta guía documenta paso a paso cómo desplegar **FarmaCore** en un servidor **Ubuntu 22.04 / 24.04** (físico, VPS o máquina virtual como Multipass), conectarlo a **PostgreSQL**, configurarlo como servicio permanente (`systemd`), habilitar la conexión remota con **pgAdmin**, autorizar el **inicio de sesión con Google en Firebase Console** y consumir la **API REST**.

---

## 1. Requisitos del Sistema y Preparación de Ubuntu

- **Sistema operativo:** Ubuntu 22.04 LTS o 24.04 LTS (64 bits).
- **Espacio en disco recomendado:** mínimo **15–20 GB** libres.
- **Node.js:** versión **22.x** (`v22.18+`, requerida porque el arranque en producción ejecuta `node server.ts` con soporte nativo de TypeScript).
- **PostgreSQL:** versión **14, 15 o 16**.
- **Salida a Internet (HTTPS/DNS):** necesaria para consultar en vivo RxNav/RxNorm, openFDA, DailyMed, MedlinePlus, INHRR Venezuela y Farmatodo.

### (Solo si usas Canonical Multipass en Windows) Ampliar disco si es de 5 GB
Por defecto Multipass crea máquinas virtuales de 5 GB, lo cual produce errores `ENOSPC: no space left on device` al instalar paquetes. En PowerShell de Windows:

```powershell
multipass stop touching-crawdad
multipass set local.touching-crawdad.disk=20G
multipass start touching-crawdad
```

Luego, dentro de Ubuntu, expande la partición si no se ajustó automáticamente:

```bash
df -h /
sudo growpart /dev/sda 1
sudo resize2fs /dev/sda1
df -h /
```

### Instalar herramientas base y Node.js 22

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl unzip ca-certificates gnupg lsb-release

# Instalar Node.js 22.x desde NodeSource
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

# Verificar versiones
node -v   # Debe ser v22.x
npm -v
```

---

## 2. Instalación y Configuración de PostgreSQL

### 2.1 Instalar PostgreSQL

```bash
sudo apt install -y postgresql postgresql-contrib
sudo systemctl enable --now postgresql
sudo systemctl status postgresql --no-pager
```

### 2.2 Crear usuario y base de datos para FarmaCore

Ingresa a la consola de PostgreSQL como administrador (`postgres`):

```bash
sudo -u postgres psql
```

Ejecuta el siguiente bloque SQL (cambia `'TuClaveSegura2026!'` por una contraseña fuerte):

```sql
CREATE USER farmacore_user WITH PASSWORD 'TuClaveSegura2026!';
CREATE DATABASE farmacore OWNER farmacore_user;

\c farmacore
GRANT ALL PRIVILEGES ON DATABASE farmacore TO farmacore_user;
GRANT ALL ON SCHEMA public TO farmacore_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO farmacore_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO farmacore_user;
\q
```

Prueba la conexión local con el usuario creado:

```bash
PGPASSWORD='TuClaveSegura2026!' psql -h 127.0.0.1 -U farmacore_user -d farmacore -c "SELECT current_database(), current_user;"
```

### 2.3 (Opcional) Permitir acceso remoto desde Windows / pgAdmin 4

Si deseas administrar la base desde **pgAdmin 4** en tu PC Windows:

1. Edita `postgresql.conf` (ajusta `16` según tu versión instalada en `/etc/postgresql/`):
   ```bash
   ls /etc/postgresql/
   sudo nano /etc/postgresql/16/main/postgresql.conf
   ```
   Descomenta y cambia:
   ```ini
   listen_addresses = '*'
   ```

2. Edita `pg_hba.conf` para autorizar tu red local (por ejemplo `10.97.0.0/24` o `192.168.1.0/24`, o `0.0.0.0/0` solo en redes privadas aisladas):
   ```bash
   sudo nano /etc/postgresql/16/main/pg_hba.conf
   ```
   Agrega al final:
   ```text
   host    all             all             0.0.0.0/0               scram-sha-256
   ```

3. Reinicia PostgreSQL y abre el puerto `5432` si usas UFW:
   ```bash
   sudo systemctl restart postgresql
   sudo ufw allow 5432/tcp   # Solo si ufw está activo
   ```

4. **Configuración correcta en pgAdmin 4 (Windows):**
   - **Host name/address:** IP del servidor Ubuntu (ej. `10.97.0.139`)
   - **Port:** `5432`
   - **Maintenance database:** **`farmacore`** *(muy importante: si dejas `postgres`, abrirás otra base de datos distinta donde las tablas de FarmaCore no están pobladas)*
   - **Username:** `farmacore_user`
   - **Password:** `TuClaveSegura2026!`

---

## 3. Instalación y Configuración de FarmaCore

### 3.1 Copiar y descomprimir el código fuente

Descarga `farmacore.zip` desde la interfaz de FarmaCore o desde `/api/v1/export-source-zip` y transfiérelo al servidor:

- **Con Multipass (PowerShell Windows):**
  ```powershell
  multipass transfer C:\Users\TuUsuario\Downloads\farmacore.zip touching-crawdad:/home/ubuntu/farmacore.zip
  ```
- **O con SCP:**
  ```powershell
  scp C:\Users\TuUsuario\Downloads\farmacore.zip ubuntu@10.97.0.139:/home/ubuntu/farmacore.zip
  ```

Dentro de Ubuntu, coloca el proyecto en `/opt/farmacore`:

```bash
sudo mkdir -p /opt/farmacore
sudo chown -R ubuntu:ubuntu /opt/farmacore
unzip -o /home/ubuntu/farmacore.zip -d /opt/farmacore
cd /opt/farmacore
```

### 3.2 Instalar dependencias y compilar el frontend

```bash
cd /opt/farmacore
npm install --no-audit --no-fund
npm run build
```

> **Nota sobre advertencias `EBADENGINE`:** Si `npm install` muestra advertencias indicando que algún paquete `@firebase/*` sugiere Node `>=24`, puedes ignorarlas en Node `v22`: el SDK de Firebase cliente se empaqueta con Vite para el navegador y funciona correctamente.

### 3.3 Configurar variables de entorno (`.env`)

Crea `/opt/farmacore/.env` a partir de `.env.example`:

```bash
cp /opt/farmacore/.env.example /opt/farmacore/.env
nano /opt/farmacore/.env
```

Contenido recomendado:

```env
PORT=3000

# Conexión PostgreSQL local
PGHOST=127.0.0.1
PGPORT=5432
PGDATABASE=farmacore
PGUSER=farmacore_user
PGPASSWORD=TuClaveSegura2026!

# Opcional: clave de Gemini para traducción automática y lector IA de PDFs regulatorios
GEMINI_API_KEY=TU_CLAVE_GEMINI_SI_APLICA

# URL pública o local donde sirves la aplicación
APP_URL=http://localhost:3000
```

### 3.4 Primera prueba de arranque y verificación de PostgreSQL

```bash
cd /opt/farmacore
NODE_ENV=production node server.ts
```

Debes ver exactamente estas líneas en consola:

```text
FarmaCore Store: PostgreSQL conectado y esquema inicializado.
FarmaCore Clinical Server listening on http://0.0.0.0:3000 (storage: postgresql)
```

Al iniciar por primera vez con `(storage: postgresql)`, FarmaCore ejecuta automáticamente `db/schema.sql` e inserta en PostgreSQL:
- Las tablas (`medicamentos`, `clasificacion_atc`, `etiquetas_fda`, `productos`, `informacion_paciente`, `adecuacion_pais`, `cola_expansion_farmacos`, `programa_actualizacion_estado`, `auditoria_sincronizacion`, `clientes_api`).
- El catálogo semilla inicial (14 principios activos), las auditorías iniciales y la API Key sandbox (`fc_demo_clinical_read_2026`).

Comprueba las filas reales en PostgreSQL desde otra terminal:

```bash
sudo -u postgres psql -d farmacore -c "SELECT COUNT(*) AS medicamentos FROM medicamentos; SELECT COUNT(*) AS auditorias FROM auditoria_sincronizacion;"
```

Detén la prueba manual con `Ctrl + C` para dejarlo configurado como servicio permanente.

---

## 4. Configurar FarmaCore como Servicio Permanente (`systemd`)

Crea el archivo de servicio:

```bash
sudo tee /etc/systemd/system/farmacore.service > /dev/null <<'EOF'
[Unit]
Description=FarmaCore Clinical Pharmacology Server
After=network-online.target postgresql.service
Wants=network-online.target postgresql.service

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/opt/farmacore
Environment=NODE_ENV=production
ExecStart=/usr/bin/node /opt/farmacore/server.ts
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF
```

Activa e inicia el servicio:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now farmacore
sudo systemctl status farmacore --no-pager
```

Si usas firewall UFW en Ubuntu, permite el puerto `3000`:

```bash
sudo ufw allow 3000/tcp
```

Verifica que está respondiendo:

```bash
curl -s http://127.0.0.1:3000/api/v1/health
```

Para ver los logs en tiempo real:

```bash
journalctl -u farmacore -f
```

---

## 5. Autorizar Firebase Console para Abrir la Ventana de Autenticación de Google

La interfaz web utiliza **Firebase Authentication (`signInWithPopup`)** con Google. Por seguridad, Firebase **rechaza** cualquier origen no autorizado (`auth/unauthorized-domain`) y **no permite IPs de red local** (como `10.97.0.139`), cerrando la ventana emergente de Google al instante.

### 5.1 Opción A: Acceso local desde Windows (`localhost` / `127.0.0.1`)

1. **Redirige el puerto `3000` en Windows** hacia la máquina virtual para abrir la app desde `http://localhost:3000` (en PowerShell como **Administrador**):
   ```powershell
   netsh interface portproxy add v4tov4 listenaddress=127.0.0.1 listenport=3000 connectaddress=10.97.0.139 connectport=3000
   netsh interface portproxy add v6tov4 listenaddress=::1 listenport=3000 connectaddress=10.97.0.139 connectport=3000
   ```
   *(Esto no afecta a otros puertos de Windows como `8080`. Para borrar las reglas luego, usa `netsh interface portproxy delete ...`).*
   - *Alternativa con SSH:* `ssh -N -L 3000:127.0.0.1:3000 ubuntu@10.97.0.139`

2. **Autoriza el dominio en Firebase Console:**
   - Ingresa a [https://console.firebase.google.com/](https://console.firebase.google.com/) con tu cuenta de Google.
   - Abre tu proyecto Firebase (el configurado en `/opt/farmacore/firebase-applet-config.json`, campo `"projectId"`).
   - En el menú izquierdo ve a **Compilación (Build) → Authentication → Settings (Configuración) → Authorized domains (Dominios autorizados)**.
   - Haz clic en **Add domain (Agregar dominio)** y verifica que estén agregados:
     - `localhost`
     - `127.0.0.1`
   - Verifica también en **Authentication → Sign-in method** que el proveedor **Google** esté **Habilitado (Enabled)** y tenga un correo de soporte asignado.

3. Abre **`http://localhost:3000`** en el navegador (evita bloqueadores de popups o extensiones que intercepten `fetch`/cookies de terceros) y haz clic en **Iniciar sesión con Google**.

### 5.2 Opción B: Uso en producción desde otros equipos (Dominio propio + HTTPS)

Si otros usuarios entrarán desde distintos PCs sin túnel local:

1. Apunta un dominio real al servidor (ej. `farmacore.tuclinica.com`).
2. Configura **Nginx + HTTPS** (con Let's Encrypt / Certbot o Cloudflare Tunnel) redirigiendo al puerto interno `127.0.0.1:3000`.
3. En **Firebase Console → Authentication → Settings → Authorized domains**, agrega `farmacore.tuclinica.com`.

### 5.3 Opción C: Usar un proyecto Firebase completamente propio

Si no tienes permisos de edición sobre el proyecto actual de `firebase-applet-config.json`:

1. En [Firebase Console](https://console.firebase.google.com/) crea un proyecto nuevo (**Add project**).
2. Activa **Authentication → Sign-in method → Google** y añade tus dominios autorizados (`localhost`, `127.0.0.1` o tu dominio HTTPS).
3. Crea una base **Cloud Firestore**, registra una **Web App (`</>`)** en **Project settings** y copia sus credenciales en `/opt/farmacore/firebase-applet-config.json` (asegurando que `"firestoreDatabaseId"` coincida con tu base, usualmente `"(default)"` si creaste la estándar).
4. Sube las reglas de `/opt/farmacore/firestore.rules` en **Firestore Database → Rules**.
5. Recompila y reinicia el servicio en Ubuntu:
   ```bash
   cd /opt/farmacore
   npm run build
   sudo systemctl restart farmacore
   ```

---

## 6. Crear API Keys y Conectar Aplicaciones Externas al Servicio REST

### 6.1 Crear una API Key
- **Desde la web (con sesión de Google activa):** entra a **API Sandbox & Clientes → Credenciales API para Aplicaciones Clínicas Externas**, completa nombre de la app e institución y pulsa **Emitir API Key**.
- **Directamente desde Ubuntu en PostgreSQL (sin requerir login de Google):**
  ```bash
  node -e '
  const crypto = require("node:crypto");
  const token = "fc_live_" + crypto.randomBytes(24).toString("hex");
  const hash = crypto.createHash("sha256").update(token).digest("hex");
  fetch("http://127.0.0.1:3000/api/v1/clients/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      apiKeyHash: hash,
      prefix: token.slice(0, 14) + "...",
      appName: "Sistema HIS Externo",
      organization: "Clinica Central",
      scopes: ["medications:read", "posology:calc", "interactions:read", "sync:trigger"]
    })
  }).then(r => r.json()).then(d => { console.log("API KEY:", token); console.log(d); });
  '
  ```
- **Clave sandbox precargada para pruebas:** `fc_demo_clinical_read_2026`

### 6.2 Parámetros de conexión REST v1

- **Puerto:** `3000` (o el configurado en Nginx/HTTPS)
- **URL base:** `http://10.97.0.139:3000/api/v1` (o `http://localhost:3000/api/v1`)
- **Cabecera opcional de autenticación:** `X-API-Key: <TU_API_KEY>`

| Endpoint | Método | Parámetros Query principales |
| --- | --- | --- |
| `/api/v1/health` | `GET` | — |
| `/api/v1/medications` | `GET` | `q`, `lang` (`es`/`en`), `country` (`VE`, `CO`, `AR`, etc.), `route`, `atc`, `whoEml`, `autoIngest`, `limit`, `offset` |
| `/api/v1/medications/:rxcui` | `GET` | `lang`, `live`, `autoIngest`, `includeInhrr` |
| `/api/v1/medications/:rxcui/posology` | `GET` | `weightKg`, `ageYears`, `lang` |
| `/api/v1/medications/:rxcui/interactions` | `GET` | `lang` |
| `/api/v1/inhrr/search` | `GET` | `q` (principio activo en español), `atc`, `take` |
| `/api/v1/farmatodo/cities` | `GET` | `country` (`VE`, `CO`, `AR`) |
| `/api/v1/farmatodo/search` | `GET` | `q`, `country`, `city`, `limit` |
| `/api/v1/openapi.json` | `GET` | — |

Ejemplo de prueba rápida:

```bash
curl -H "X-API-Key: fc_demo_clinical_read_2026" \
  "http://127.0.0.1:3000/api/v1/medications?q=amoxicilina&lang=es&country=VE"
```

---

## 7. Diagnóstico Rápido de Problemas Comunes

| Síntoma | Causa probable | Solución |
| --- | --- | --- |
| Logs muestran `(storage: local-file)` | `.env` ausente, `WorkingDirectory` mal configurado o credenciales PG erróneas | Verifica `/opt/farmacore/.env`, `WorkingDirectory=/opt/farmacore` en `systemd` y prueba `psql` con `PGUSER` y `PGPASSWORD`. |
| Tablas creadas pero aparecen vacías en pgAdmin | pgAdmin está conectado a la base `postgres` en vez de `farmacore` | Cambia **Maintenance database** a `farmacore` y abre `Databases → farmacore → Schemas → public → Tables`. |
| Ventana de Google se cierra (`auth/unauthorized-domain`) | Estás entrando por IP privada o falta `localhost`/`127.0.0.1` en Firebase | Entra por `http://localhost:3000` (con `netsh` o SSH) y agrega `localhost` / `127.0.0.1` en **Firebase Console → Authentication → Settings → Authorized domains**. |
| `Failed to fetch` en Farmatodo o fuentes externas | Servicio `farmacore` caído o sin DNS/salida HTTPS en la VM | Revisa `systemctl status farmacore` y prueba `curl -I https://rxnav.nlm.nih.gov/REST/version.json` desde Ubuntu. |
