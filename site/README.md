# Žele floristika

Hero page for **Žele floristika**, a Kaunas dessert shop making 3D jelly cakes (3D želė tortai).

The hero centres on a live jelly cake drawn on a `<canvas>`:

- On load the jelly plops onto its plate and a needle injects a peony petal by petal, the way the real cakes are made.
- The jelly wobbles when you poke or drag it, and the gloss follows the pointer.
- Visitors pick a flower (peony, rose, dandelion, daisy), tap the cake to inject it, switch the jelly colour, then call to order.
- Lithuanian by default with an English toggle; respects `prefers-reduced-motion`; keyboard accessible.

## Files

| File | What it is |
|---|---|
| `index.html` | Page markup, styles, copy (LT/EN), dock UI and wiring |
| `jelly.js` | Canvas engine: `JellyCake.create(canvas, { reducedMotion, getSlot, onInject })` |

No build step and no dependencies. Fonts (Gloock, Schibsted Grotesk) load from jsDelivr.

## Run locally

Open `index.html` in a browser, or serve the folder:

```sh
cd site && python3 -m http.server 8000
```

## Preview

GitHub Pages serves the `gh-pages` branch, which holds only these site files:
https://krutas.github.io/zele-floristika-website/

## Contact details used on the page

Phone (8-675) 06683, Kaunas, from the shop's Facebook page.
