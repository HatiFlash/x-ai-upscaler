# X AI Upscaler

[English](README.md)

Un userscript qui rend les photos de X (Twitter) plus nettes grâce à l'IA, directement dans la visionneuse. Ouvre une photo : elle passe en HD, deux fois plus large et deux fois plus haute.

Tout est calculé sur ta carte graphique. Tes photos ne sont envoyées à aucun serveur.

![Original à gauche, HD à droite](images/before-after.png)

## Installation

1. Installe [Tampermonkey](https://www.tampermonkey.net/).
2. Ouvre [x-ai-upscaler.user.js](https://github.com/HatiFlash/x-ai-upscaler/raw/main/x-ai-upscaler.user.js) et confirme l'installation.
3. Recharge X et ouvre une photo.

## Fonctions

- **Un seul bouton** pour basculer entre l'original et la HD. Il se remplit pendant le calcul.
- **Comparateur avant / après** à faire glisser sur la photo.
- **Loupe** qui suit la souris. La molette règle le zoom.
- **Deux rendus** : Doux lisse le bruit et les artefacts de compression, Net garde les textures et le grain.
- **Enregistrement** de la photo HD ou de l'original.
- **Interface discrète** qui s'efface quand la souris ne bouge plus, en français ou en anglais.

| Comparateur | Loupe | Menu |
|---|---|---|
| ![Comparateur](images/compare.png) | ![Loupe](images/magnifier.png) | ![Menu](images/menu.png) |

## Raccourcis

| Touche | Action |
|---|---|
| `V` | Basculer entre original et HD |
| `C` | Comparateur avant / après |
| `Z` | Loupe |
| `H` | Forcer la HD sur une photo déjà nette |
| `Échap` | Quitter le comparateur ou la loupe |

## Configuration requise

- Un navigateur avec **WebGPU** et l'accélération matérielle activée, par exemple Chrome, Edge ou Brave à jour.
- Un gestionnaire de scripts comme [Tampermonkey](https://www.tampermonkey.net/). Sur Chrome et Edge, il faut parfois autoriser les scripts utilisateur dans les réglages de l'extension.
- Une carte graphique dédiée est conseillée. Une photo de 1280 × 1920 prend environ 0,3 s sur une RTX 5070 Ti. Ce sera plus long sur une carte moins puissante.

Le script n'a été testé que sous Windows avec cette carte, dans des navigateurs basés sur Chromium. Firefox n'est pas testé.

## Bon à savoir

- La première photo est plus lente : le modèle d'IA (environ 5 Mo) est téléchargé une seule fois, vérifié, puis gardé dans le cache du navigateur.
- Si une photo a déjà assez de pixels pour la place qu'elle occupe, le script n'y touche pas. Appuie sur `H` pour forcer la HD, ou active « Toujours forcer la HD » dans le menu.
- L'IA devine les détails manquants. Les très petits textes et les visages lointains peuvent être faux : ne t'y fie pas pour lire ou identifier quelque chose.
- Rien ne tourne pendant que tu fais défiler le fil. Le calcul commence quand tu cliques sur une photo.

## Vie privée

Pas de pistage, pas de publicité, pas de compte. Le script ne contacte que `pbs.twimg.com` (les photos de X) et GitHub (les modèles d'IA).

## Crédits

- Modèles d'IA : [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) de Xintao Wang, licence BSD 3-Clause.
- Photo des captures : NASA.

Sans lien avec X Corp. Publié sous [licence MIT](LICENSE).
