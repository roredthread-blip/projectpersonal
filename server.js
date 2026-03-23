// TikTok Canlı Yayın Bağlantı Sunucusu
// Bu dosya TikTok'tan verileri alır ve Canvas üzerindeki oyununuza gönderir.

const express = require('express');
const http = require('http');
const { Server } = require("socket.io");
const { WebcastPushConnection } = require('tiktok-live-connector');

// Node 18+ has global fetch. Older Node? fallback to dynamic import.
const _fetch = global.fetch || ((...args) => import('node-fetch').then(({ default: f }) => f(...args)));

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Cache kapat (OBS/Chrome eski index'i göstermesin)
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Surrogate-Control', 'no-store');
  next();
});

// index.html ve diğer dosyaları erişilebilir yapıyoruz
app.use(express.static(__dirname));

// Ana sayfaya girildiğinde index.html'i göster
app.get('/', (req, res) => {
    res.sendFile(__dirname + '/index.html');
});

// ------------------------------------------------------------
// TikTok public profile helper (manual MVP avatar fetch)
// Not guaranteed (TikTok may rate-limit / change markup). We keep a TTL cache.
// ------------------------------------------------------------
const tiktokProfileCache = new Map();
const TT_CACHE_TTL_MS = 10 * 60 * 1000;

function cleanUniqueId(v) {
  return (v || '').toString().trim().replace(/^@/, '').replace(/\s+/g, '').slice(0, 64);
}

function cacheGet(key) {
  const it = tiktokProfileCache.get(key);
  if (!it) return null;
  if (Date.now() - it.t > TT_CACHE_TTL_MS) {
    tiktokProfileCache.delete(key);
    return null;
  }
  return it.v;
}

function cacheSet(key, value) {
  tiktokProfileCache.set(key, { t: Date.now(), v: value });
}

function tryExtractJsonField(html, field) {
  // Matches: "field":"..."
  const re = new RegExp('\\"' + field + '\\\"\\s*:\\s*\\"([^\\"]+)\\"');
  const m = html.match(re);
  return m ? m[1] : null;
}

app.get('/api/tiktok-profile', async (req, res) => {
  const username = cleanUniqueId(req.query.username);
  if (!username) return res.status(400).json({ ok: false, error: 'username_required' });

  const cached = cacheGet(username);
  if (cached) return res.json({ ok: true, ...cached, cached: true });

  try {
    const url = `https://www.tiktok.com/@${encodeURIComponent(username)}`;
    const r = await _fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7'
      }
    });

    const html = await r.text();

    // Try common fields TikTok embeds in page JSON
    const avatar = (
      tryExtractJsonField(html, 'avatarLarger') ||
      tryExtractJsonField(html, 'avatarMedium') ||
      tryExtractJsonField(html, 'avatarThumb')
    );
    const nickname = (
      tryExtractJsonField(html, 'nickname') ||
      tryExtractJsonField(html, 'uniqueId') ||
      username
    );

    const out = {
      username,
      nickname: (nickname || username).replace(/\\u002F/g, '/'),
      avatar: avatar ? avatar.replace(/\\u002F/g, '/') : null
    };

    cacheSet(username, out);
    return res.json({ ok: true, ...out, cached: false });
  } catch (e) {
    return res.json({ ok: false, username, nickname: username, avatar: null, error: 'fetch_failed' });
  }
});

// TikTok bağlantı değişkeni
let tiktokLiveConnection = null;

io.on('connection', (socket) => {
    console.log('Bir kullanıcı arayüze bağlandı.');

    // Arayüzden (index.html) gelen bağlantı isteği
    socket.on('connectToTiktok', async (username) => {
        username = (username || '').toString().trim().replace(/^@/, '');
        try {
            // Eğer halihazırda bir bağlantı varsa önce onu kapat
            if (tiktokLiveConnection) {
                tiktokLiveConnection.disconnect();
            }

            tiktokLiveConnection = new WebcastPushConnection(username);

            tiktokLiveConnection.connect().then(state => {
                console.info(`✅ TikTok Canlı Yayınına Bağlanıldı: ${username}`);
                socket.emit('tiktokStatus', { success: true, message: `Bağlanıldı: ${username}` });
            }).catch(err => {
                console.error('❌ Bağlantı Hatası!', err);
                socket.emit('tiktokStatus', { success: false, message: 'Bağlantı başarısız!' });
            });

            // TikTok'tan BEĞENİ (Like) geldiğinde
            tiktokLiveConnection.on('like', data => {
                io.emit('tiktokLike', {
                    username: data.uniqueId,
                    likeCount: data.likeCount || data.like || 1,
                    profilePictureUrl: data.profilePictureUrl || data.avatar || data.avatarThumb || null
                });
            });

            
            // TikTok'tan PAYLAŞIM (Share) geldiğinde
            tiktokLiveConnection.on('share', data => {
                io.emit('tiktokShare', {
                    username: data.uniqueId,
                    nickname: data.nickname || data.uniqueId,
                    shareCount: data.shareCount || 1,
                    count: data.shareCount || 1,
                    profilePictureUrl: data.profilePictureUrl || data.avatar || data.avatarThumb || null
                });
            });

            // TikTok'tan TAKİP (Follow) geldiğinde
            tiktokLiveConnection.on('follow', data => {
                io.emit('tiktokFollow', {
                    username: data.uniqueId,
                    nickname: data.nickname || data.uniqueId,
                    profilePictureUrl: data.profilePictureUrl || data.avatar || data.avatarThumb || null
                });
            });

// TikTok'tan HEDİYE (Gift) geldiğinde
            tiktokLiveConnection.on('gift', data => {
                if (data.giftType === 1 && !data.repeatEnd) {
                // Streak hediyelerde repeatEnd gelmeden event'i atlıyoruz.
                // Ancak bazı yayınlarda CORGI (6267) streak gibi düşebiliyor; onu asla kaçırma.
                if (String(data.giftId) !== '6267') return;
            }

                const repeat = data.repeatCount || 1;
                const unit = data.diamondCount || data.diamondCost || data.giftDiamondCount || 0;
                const coins = unit * repeat;

                io.emit('tiktokGift', {
                    giftType: data.giftType,
                    repeatEnd: !!data.repeatEnd,
                    username: data.uniqueId,
                    nickname: data.nickname || data.uniqueId,
                    giftName: data.giftName,
                    giftId: data.giftId || null,
                    giftCode: String(data.giftId || ''),
                    coins: coins || 0,
                    repeatCount: repeat,
                    count: repeat,
                    profilePictureUrl: data.profilePictureUrl || data.avatar || data.avatarThumb || null
                });
            });

        } catch (error) {
            socket.emit('tiktokStatus', { success: false, message: 'Sunucu hatası!' });
        }
    });
});

const PORT = process.env.PORT || 3000;

// Sunucuyu başlat
server.listen(PORT, () => {
    console.log('=============================================');
    console.log('🚀 Oyun Sunucusu Başarıyla Çalıştı!');
    console.log('🌐 OBS Tarayıcı Kaynağı URL: http://localhost:${PORT}');
    console.log('=============================================');
});