# Beatles • Dengarkan Bersama (Versi Website)

Versi web ringan untuk fitur **Dengarkan Bersama (Listen Together)** dari aplikasi **Beatles (NanzBeatles)** sehingga teman dapat ikut mendengarkan musik secara real-time lewat browser tanpa harus mengunduh aplikasi Android.

## Fitur
- **Masuk Sebagai Tamu Saja**: Hanya menampilkan input **Nama Pengguna** dan **Kode Ruangan** (tidak ada opsi membuat ruangan baru di web).
- **Mendukung Tautan Undangan Langsung**: Membaca `?code=XXXXXXXX` secara otomatis pada rute `/` maupun `/listen?code=XXXXXXXX`.
- **Sinkronisasi Audio Real-Time**: Terhubung langsung ke `wss://api.auramusic.site/ws` (`join_room`, `buffer_ready`, `sync_playback`, `sync_state`, `request_sync`, `reconnect`), lengkap dengan streaming audio proxy `/api/stream` (dukungan `Range` byte seeking & fallback otomatis).
- **Request Lagu ke Host**: Cari lagu/video YouTube Music langsung dari browser dan kirim request ke host (`suggest_track`), lengkap dengan status request (Menunggu Host / Disetujui / Ditolak).
- **Antrean & Daftar Pendengar**: Pantau antrean lagu dan siapa saja yang terhubung di ruangan secara langsung.

## Cara Menjalankan

Memerlukan **Node.js 20+** (tanpa perlu `npm install` karena tidak memakai dependency eksternal).

```bash
cd web-listen-together
npm start
```

Lalu buka di browser:
- `http://localhost:3000/listen`
- atau langsung dengan kode ruangan: `http://localhost:3000/listen?code=XXXXXXXX`

### Variabel Lingkungan Opsional
- `PORT`: Port HTTP server (default: `3000`)
- `HOST`: Alamat bind server (default: `0.0.0.0`)
- `LISTEN_TOGETHER_WS_URL`: Override URL WebSocket Listen Together (default: `wss://api.auramusic.site/ws`)

## Pengujian
```bash
npm test
```
