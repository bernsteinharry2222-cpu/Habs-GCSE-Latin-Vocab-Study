# Habs GCSE Vocab List (2028 Exam)

An accessible, minimalist OCR GCSE Latin 2028 vocabulary trainer containing exclusively the official 450 Defined Vocabulary List words and 125 Restricted English-to-Latin words.

## Deploying Publicly So Classmates & Teachers Can Access It (Free 24/7 URL)

This project is pre-configured with a production `Dockerfile` (including Linux Tesseract + PDF OCR), `render.yaml`, and private per-user `@habselstree.org.uk` session authentication.

### Deploy on Render.com (Takes ~2 Minutes)
1. Create a new GitHub repository (e.g. `habs-gcse-latin-vocab`) and push this folder:
   ```bash
   git remote add origin https://github.com/YOUR_USERNAME/habs-gcse-latin-vocab.git
   git branch -M main
   git push -u origin main
   ```
2. Sign in to [https://dashboard.render.com](https://dashboard.render.com), click **New + -> Blueprint** (or **Web Service**), and select your `habs-gcse-latin-vocab` repo. Render automatically detects `render.yaml` and `Dockerfile`.
3. In Render's **Environment Variables**, add your email sender credentials so `@habselstree.org.uk` verification codes from **Habs Classics App** deliver straight to inboxes:
   - **Gmail App Password**: `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_USER=yourname@gmail.com`, `SMTP_PASS=<16-char Google App Password>`, `SMTP_FROM_EMAIL=yourname@gmail.com`
   - **Or Resend**: `RESEND_API_KEY=re_...`, `RESEND_FROM=onboarding@resend.dev`
4. Click **Apply / Deploy**. Render gives you a live HTTPS URL (for example `https://habs-gcse-latin-vocab.onrender.com`) that anyone at Habs can open from any phone, iPad, or laptop.

*(Tip: For permanent SQLite storage across redeploys on Render paid plans, mount a Persistent Disk at `/var/data` and set `DATA_DIR=/var/data`.)*

## Running Locally on Mac
Double-click `Launch Habs Latin Vocab.command` or run:

```bash
python3 server.py
```

Then open http://127.0.0.1:8788.
