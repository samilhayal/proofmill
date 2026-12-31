# Bitiş: tam ürün ve puan

Kapsam küçük olabilir; içindeki her şey gerçek kullanıcıya hazır olur. Sıra:

1. `play --repo D`, sonra `look --repo D` (iki düzeltme turuna kadar).
2. `tam --repo D`: model çağırmaz. Denemeler, planın kuralları, her ekran boyu, ilk açılış, boş, beklerken, hata ve internetsiz ekranlar,
   erişilebilirlik, açılış hızı, ikon, gizlilik sayfası, telefonda mağaza resimleri. ✗ varken "bitti" deme; düzelt ve yeniden koş.
   - Durum ekranları robotta şu adlarla akış ister: `durum-ilk-acilis`, `durum-bos`, `durum-yukleniyor` (`{"net":"slow"}`),
     `durum-hata` (`{"net":"fail"}`), `durum-cevrimdisi` (`{"net":"offline"}`).
   - Gerçekten gereksizse `docs/proofmill/tam-urun.md`: `- durum-hata: gerekmez, çünkü uygulama ağ kullanmaz`. Yalnız ağ ve boş
     ekran durumları, mağaza ve gizlilik böyle geçilebilir. Gerekçeyi kullanıcıya söyle.
   - ☐ satırları (gerçek telefon, mağaza onayı) kullanıcının adımıdır; yapılmış gibi yazma.
   - **Kalan bulgular** satırı ✗ ise `kalan --repo D`: başka model, denetimlerin açık bıraktığı her bulguyu bugünkü kodla karşılaştırır
     (düzelmiş, hata değil, düzeltilecek, bırakılabilir, kullanıcının kararı). Düzeltilecekler için verdiği `ekip` komutunu çalıştır.
     Kullanıcıya kalanları tek mesajda şıklı sor; cevabı `--kapat ID --neden "…"` ya da `--duzelt ID --neden "…"` ile yaz.
     Bulguyu kullanıcı demeden sen kapatma.
3. `puan --repo D`: iki model onaylı ihtiyaç listesindeki kriterlere, liste yoksa tasarım, teknoloji, kod, performans, güvenlik, ilk an (hook) ve geri dönme (retention) için ayrı puan verir,
   sonra bir kez tartışır. Düşük olan geçer. 8 altı her başlığın "yapılacak" satırlarını iş yap, sonra 1, 2 ve 3'ü yeniden koş; ikinci
   seferde yalnız 8 altı yeniden puanlanır. En çok iki iyileştirme turu; hâlâ 8 altıysa puanı ve nedenini söyle, kararı kullanıcı verir.
   - Puan görüştür, kanıt değildir. Geri dönme puanı gerçek kullanıcı gelene kadar tahmindir; böyle söyle.
   - Kullanıcıyı kandıran yolla (sahte acele, suçluluk, gizli bedel) puan yükseltme.
4. `deliver`, sonra teslim mesajı: çalışan uygulama, ekranlar, puanlar, denenmeyenler, kullanıcının adımları.
