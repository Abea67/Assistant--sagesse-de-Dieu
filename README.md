# Assistant WhatsApp IA — Centre Guérison La Sagesse de Dieu

Version **sans Meta / sans token Facebook / sans vérification entreprise**.
Connexion WhatsApp par **QR code** (comme WhatsApp Web).

## Ce que ça fait (automatique)

- 1 message reçu → attend 60s, puis répond (si le directeur n'a pas déjà répondu)
- 2 messages d'affilée → réponse immédiate
- Appel manqué → réponse immédiate
- Le directeur répond depuis le WhatsApp → l'IA se tait sur cette conversation
- Mémoire des conversations + ton humain/compassionnel
- Interdit: conseil médical, traitement, remède, promesse de guérison

## Mise en place simple (une seule fois)

Je ne peux pas me connecter à tes comptes Render/Neon/Groq à ta place, mais voici le chemin le plus court.

### Étape 1 — Créer les 2 clés gratuites (2 minutes)
1. **Neon** (base gratuite) : https://neon.tech → créer un projet → copier `DATABASE_URL`
2. **Groq** (IA gratuite) : https://console.groq.com → créer une API key → copier `GROQ_API_KEY`

### Étape 2 — Mettre ce projet sur GitHub
Sur ton téléphone/PC, crée un repo GitHub et envoie ce dossier `assistant-sagesse-de-dieu`.

### Étape 3 — Déployer sur Render (gratuit)
1. https://render.com → New + → **Web Service** → connecte le repo
2. Réglages :
   - Build Command: `npm install`
   - Start Command: `npm start`
3. Variables d'environnement (Environment) :
   - `DATABASE_URL` = (ta valeur Neon)
   - `GROQ_API_KEY` = (ta clé Groq)
   - `ADMIN_SECRET` = (un mot de passe long, ex: `une phrase longue et unique, inventée par vous`)
   - `TICK_SECRET` = (le même ou un autre secret)
   - `DIRECTOR_NUMBERS` = numéro du directeur sans + (ex: `2250700000000`)
4. Déployer.

### Étape 4 — Connecter le WhatsApp du Centre (le lien QR)
Ouvre ce lien (remplace par ton URL Render et ton secret) :

`https://TON-SERVICE.onrender.com/qr?secret=TON_ADMIN_SECRET`

Puis sur le téléphone du Centre : **WhatsApp → Appareils connectés → Connecter un appareil** → scanner le QR.

Quand le statut passe à **open**, c'est activé automatiquement.

### Étape 5 — Garder l'assistant éveillé (gratuit, obligatoire sur Render free)
Crée un cron gratuit sur https://cron-job.org :
- URL : `https://TON-SERVICE.onrender.com/tick?secret=TON_TICK_SECRET`
- Fréquence : **toutes les 1 minute**

Ça garantit le délai de 60s et évite la mise en veille.

## Liens utiles (après déploiement)

- Connexion QR : `/qr?secret=TON_SECRET`
- État : `/health`
- Accueil : `/?secret=TON_SECRET`

## Si tu veux, je peux aussi
- te préparer le repo GitHub propre (fichiers prêts)
- te donner les valeurs exactes à copier/coller champ par champ sur Render

## Sécurité et urgences

- `ADMIN_SECRET` et `TICK_SECRET` sont obligatoires (lettres et chiffres, au moins 24 caractères). La page d'accueil s'ouvre avec `/?secret=...`.
- Message évoquant un danger vital ou le suicide : réponse fixe immédiate (SAMU 112, pompiers 118) et alerte aux `DIRECTOR_NUMBERS`. La détection par mots-clés ne remplace pas une surveillance humaine.
- Connexion non officielle (Baileys) : WhatsApp peut bloquer le numéro.

Quota : relais automatique entre `gpt-oss-20b` et `gpt-oss-120b` ; maximum `MAX_REPLIES_PER_DAY` (20) réponses par personne sur 24 h, urgences exemptées.

Troisième relais facultatif : `GEMINI_API_KEY`. Attention : en offre gratuite, Google utilise les messages envoyés pour améliorer ses produits.
