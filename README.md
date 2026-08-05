# Cloud S3

Universal **web console** for any **S3-compatible** object storage  
(AWS S3, MinIO, Ceph, Cloudflare R2, custom KOS endpoints, etc.).

Built as a portfolio / demo project — a practical browser UI for day-to-day bucket work.

---

## Why this exists

Working with object storage from the CLI is powerful but slow for everyday tasks.  
**Cloud S3** is a small FastAPI + browser console so you can:

- connect with access/secret keys  
- browse buckets & folders  
- upload / download / delete  
- preview files  
- create folders  
- generate public / presigned links  

Credentials can stay on **your laptop browser only** (per profile).

---

## Quick start

```bash
git clone <your-repo-url> cloud-s3
cd cloud-s3
chmod +x run.sh
./run.sh
```

Open: **http://127.0.0.1:8787/login**

### Demo login (UI only — not S3 keys)

| | |
|--|--|
| Username | `demo` or `demo@example.com` |
| Password | `demo@123` |

Same values live in `UI_PASSWORD.txt` (change anytime).

### Connect to storage

1. Pick a profile (`Default` / `Development` / `Staging` / `Production`)  
2. Set **Endpoint** (default `http://127.0.0.1:9000` for local MinIO — Edit for AWS etc.)  
3. Enter Access Key + Secret  
4. Tick **Save keys on this PC** (optional) → **Connect**

---

## Features

| Feature | Description |
|---------|-------------|
| Multi-profile | Named profiles for different environments |
| Local key save | Access + secret stored in browser `localStorage` per profile |
| Browse | Buckets, folders, pagination |
| Search / filters | Find objects quickly |
| Upload / mkdir | Write into current path |
| Download / delete | Common object ops |
| Preview | Image, PDF, video, audio, small text |
| Links | Public URL + temporary presign |
| Editable endpoint | Any S3-compatible URL |
| Optional proxy | `proxy.env` for corporate networks |

---

## Stack

- **Python** · FastAPI · Uvicorn · Boto3  
- **Frontend** · HTML / CSS / vanilla JS (no heavy SPA framework)  
- **Session** · cookie session after UI login  
- **Settings** · `~/.cloud-s3/settings.json`  

---

## Privacy notes

- UI password: `UI_PASSWORD.txt`  
- S3 keys: browser only when “Save keys on this PC” is used  
- Do not commit real Access Keys to Git  

---

## Optional: local MinIO for demos

```bash
# example
docker run -p 9000:9000 -p 9001:9001 \
  -e MINIO_ROOT_USER=minioadmin \
  -e MINIO_ROOT_PASSWORD=minioadmin \
  minio/minio server /data --console-address ":9001"
```

Then in Cloud S3: endpoint `http://127.0.0.1:9000`, keys `minioadmin` / `minioadmin`.

---

## Resume blurb (optional)

> Built **Cloud S3**, a lightweight S3-compatible object-storage web console (FastAPI + Boto3) with multi-profile connect, browser-local credential storage, browse/upload/download, preview, and presigned links — usable with MinIO, AWS S3, or any path-style S3 API.

---

## License

Use freely for learning and portfolio demos.  
Replace demo passwords before any shared hosting.
