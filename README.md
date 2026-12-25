# Les Augustiniades – site de vote

Site de vote en ligne pour le concours des chorales de la paroisse Saint-Augustin de Ngousso.
Node.js + Express, SQLite, Server-Sent Events. Conforme au cahier des charges (PDF à la racine).

## Pages
| Adresse | Rôle |
|---|---|
| `/` | Accueil : liste des chorales |
| `/chorale/:id` | Photo, vidéo, présentation, bouton « Voter pour cette chorale » |
| `/merci` | Confirmation, puis redirection vers les résultats |
| `/resultats` | Classement (ou « résultats dévoilés à la fin ») |
| `/admin` | Administration (mot de passe `ADMIN_PASSWORD`) |
| `/live` | Écran de la finale (admin connecté, ou lien secret affiché dans l'admin) |

## Lancer en local
```
npm install
ADMIN_PASSWORD=motdepasse SALT=phrase-secrete npm start
```

## Variables d'environnement
`PORT` (3000), `HOST`, `ADMIN_PASSWORD`, `SALT` (sert au hachage et au lien secret du live : ne plus le changer une fois les votes ouverts),
`PUBLIC_URL` (https://…, pour le QR code et les aperçus de partage), `DATA_DIR` (dossier de `data.db` et `uploads/`),
`TURNSTILE_SITEKEY` / `TURNSTILE_SECRET` (facultatif : anti-robot Cloudflare Turnstile).

## Votes payants (`paiement.js`)
Packs, prix du vote et passage gratuit/payant : onglet « Packs & paiements » de l'admin. Sans `PAY_PROVIDER`, le mode payant est impossible.
- `PAY_PROVIDER=sim` : simulation, aucun argent. `PAY_PROVIDER=campay` : MTN MoMo et Orange Money, sur la page de paiement CamPay.
- CamPay : `PAY_MODE` (`live` pour les vrais paiements sur campay.net, sinon essai sur demo.campay.net), `CAMPAY_TOKEN` (« permanent access token »,
  rubrique APP KEYS de l'application), `CAMPAY_WEBHOOK_KEY` (clé webhook de l'application). Le compte d'essai se crée sur https://demo.campay.net.
  Adresse de rappel à déclarer dans l'application CamPay (GET ou POST) : `PUBLIC_URL/api/pay/webhook/campay`. Ces clés restent dans le `.env` du serveur.
- Un avis ne crédite rien : le serveur revérifie chaque paiement chez le prestataire (montant, devise, référence, transaction), puis le compte une seule fois.
- Les paiements en attente sont revérifiés automatiquement. Un paiement confirmé plus de 15 min après la clôture passe « À vérifier ».
- Tests : `node --test test/paiement.test.js` (faux prestataire local, environ 30 s).

## Anti-fraude
Cookie + localStorage, empreinte navigateur hachée (détection, blocage optionnel), limite de votes par connexion (réglable dans l'admin),
limitation de débit (1 tentative / 3 s), Turnstile si configuré, journal des votes avec détection des rafales et annulation depuis l'admin.
Aucune IP n'est stockée en clair. Après l'événement : « Effacer les données techniques » dans l'admin.

## Écran live
Trois modes pilotés depuis l'admin : classement en direct, suspense (classement caché), révélation du podium (3e, 2e, puis le vainqueur avec confettis).
Touche `F` pour le plein écran. Reconnexion automatique.

## Déploiement (dossier `deploy/`)
- `nginx.conf` : proxy vers Node, vidéos servies directement par Nginx, SSE sans tampon. HTTPS via certbot.
- `augustiniades-vote.service` : service systemd (`/var/www/augustiniades-vote/app`, données dans `/var/www/augustiniades-vote/data`).
- `backup.sh` : sauvegarde horaire de la base (cron), conservée 7 jours.

## Vidéos
Compresser avant l'envoi : MP4 H.264 + AAC, 720p, ~2 Mbit/s (HandBrake). Garder une copie YouTube « non répertoriée » :
l'admin peut basculer toutes les vidéos sur YouTube en un clic si le serveur sature.
