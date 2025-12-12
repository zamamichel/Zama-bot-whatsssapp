# Zama-bot-whatsssapp

Bot WhatsApp simple.

Déploiement rapide:
- Ajouter les variables d'environnement sur Render (VERIFY_TOKEN, WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, OWNER_PHONE, APP_SECRET optionnel).
- S'assurer que package.json contient "start": "node Server.js".
- Merger la branche `render-ready` dans `main` (ou déployer directement la branche).
- Configurer le webhook dans Meta: URL `https://<ton-service>/webhook` et le même VERIFY_TOKEN.
