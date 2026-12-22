# Assistant WhatsApp IA — Centre Guérison La Sagesse de Dieu (version Meta Cloud API)

Connexion officielle via la **WhatsApp Cloud API** : plus de QR code, plus de déconnexions.

## Où mettre le code
1. Dossier sur **GitHub** (dépôt privé conseillé).
2. **Render** lit ce dépôt, installe et lance `npm start` : c'est là que le code tourne.
3. **Meta** n'héberge pas le code : il envoie les messages à `https://TON-SERVICE.onrender.com/webhook`.

## Étapes
1. Envoyer ces fichiers sur GitHub (remplacer l'ancien contenu).
2. Render > Environment : `DATABASE_URL`, `GROQ_API_KEY`, `ADMIN_SECRET`, `TICK_SECRET`, `DIRECTOR_NUMBERS`,
   `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `META_APP_SECRET`.
3. **Jeton permanent** (le jeton de test expire en 24 h) : business.facebook.com > Paramètres > Utilisateurs système > créer un utilisateur système (Admin) > lui assigner l'app > Générer un jeton avec `whatsapp_business_messaging` et `whatsapp_business_management`.
4. Webhook : Meta > WhatsApp > Configuration > URL `…/webhook` + `WHATSAPP_VERIFY_TOKEN`, abonner le champ **messages**.
5. Cron gratuit (cron-job.org) toutes les minutes sur `/tick?secret=TICK_SECRET`.
6. Page d'instructions de l'IA : `/instructions?secret=ADMIN_SECRET`.

## Différences avec la version QR (à connaître)
- **Appels manqués** : gérés via la *Calling API* de Meta (voir plus bas). Il faut l'activer, sinon aucun appel n'est signalé.
- **Réponse du directeur depuis son téléphone** : elle n'est pas vue par l'API sur ce numéro, donc l'IA ne se tait plus automatiquement. Le directeur peut écrire depuis un numéro listé dans `DIRECTOR_NUMBERS` pour mettre l'IA en pause sur sa conversation.
- Le numéro doit être enregistré sur la Cloud API (il ne peut plus servir dans l'appli WhatsApp classique, sauf mode « coexistence » proposé par Meta).
- Réponses libres autorisées dans les 24 h suivant le dernier message du client.

## Mettre à jour l'IA par WhatsApp (numéro 64288441)
Depuis ce numéro, écrivez au numéro WhatsApp de l'assistant. Seuls les messages qui **commencent par `Ai:`** sont pris comme mise à jour :
- `Ai: Le savon au karité coûte 2000 FCFA, livraison gratuite à Cotonou.` (produit)
- `Ai: Si on demande les horaires, réponds : du lundi au vendredi, 9h–17h.` (façon de répondre)
- `Ai: Correction : on ne dit plus « le Centre » mais « notre maison de prière ».`
- `Ai: liste` voir les mises à jour · `Ai: supprimer 2` retirer la n° 2
Sans `Ai:`, le message n'est pas une mise à jour. Photo de produit : mettez `Ai: …` en légende (seul le texte est retenu). Changez ou ajoutez des numéros avec `UPDATE_NUMBERS` (séparés par des virgules).

## Commandes « / » et « \ »
- **Un client** qui envoie `/` : l'IA ne lui écrit plus jusqu'à demain 7h (cela ne concerne que lui). `\` : elle reprend le même jour.
- **Le directeur** (numéro de `DIRECTOR_NUMBERS` ou `UPDATE_NUMBERS`, ou en répondant depuis l'app en mode coexistence) qui écrit `/` : silence pour **tout le monde** jusqu'à demain 7h. `\` réactive. Les urgences vitales reçoivent toujours la réponse de sécurité.
- Le directeur reçoit une fois par jour une astuce rappelant ces commandes (mode coexistence).

## Ne plus répondre à un numéro ou à un nom (depuis le numéro de mise à jour)
- `Ai: bloquer 22967566800` ou `Ai: bloquer George`
- `Ai: débloquer George` · `Ai: liste blocage`
Un nom est cherché parmi les contacts déjà connus ; s'il y en a plusieurs, l'assistant donne leurs numéros pour choisir.

## Règles de réponse
- 1 message : attente de 5 min (`REPLY_DELAY_MS=300000`), puis réponse si personne n'a répondu. 2 messages d'affilée : réponse immédiate.
- Les groupes sont ignorés. Heures de travail : `ACTIVE_HOURS=7-24`.
- Maladie : l'IA pose des questions, reformule ce qu'elle a compris, puis dit d'attendre l'équipe. Aucun diagnostic nommé, aucun traitement.

## Appels manqués (Calling API de Meta)
1. Meta > WhatsApp > Configuration > paramètres d'appel du numéro : activer les appels (Calling).
2. Webhook : abonner aussi le champ **calls**.
3. L'assistant ne décroche jamais : quand l'appel se termine, il envoie tout de suite le message « J'ai vu votre appel… » (une fois par jour et par personne).
Si Meta masque le numéro de l'appelant (identifiant d'utilisateur), aucune réponse n'est possible pour cet appel.

## Modes du directeur (depuis le numéro de mise à jour)
- `Ai: absent` : l'IA répond tout de suite à tout le monde.
- `Ai: présent` : l'IA ne répond à personne (urgences vitales exceptées).
- `Ai: normal` : attente de 5 min pour un message seul, réponse immédiate si la personne écrit deux fois de suite.
Le mode reste actif jusqu'à ce que vous le changiez ; il s'affiche sur la page d'accueil.

## Pour les clients
Le premier message de la journée explique : `/` = l'IA se tait jusqu'à demain, `\` = elle reprend. Ces deux commandes ne reçoivent aucune réponse.
