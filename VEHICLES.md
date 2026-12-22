# Zoomers vehicles

Working draft for exploring new models. Art direction is open. Each vehicle can have its own theme, materials, palette and animation style.

## Designing for play

Start with the view players spend the most time seeing. From the chase camera, can they tell where the vehicle is heading, see their chosen colour and read the space around barriers? From overhead, can spectators pick it out in a group?

A distinctive silhouette helps at both distances. Try the model in motion before investing time in details. A painted panel, patterned wing, fabric stripe or illuminated rim could all carry the player's colour. Check how the design reads across the full palette, including during boost.

## Fit and fairness

Vehicle choice is cosmetic. The shared simulation controls movement, turning, boost and collisions. The current collision radius is **0.25 arena units** for every rider. Camera behaviour is shared across models.

The renderer expects the nose along +X and up along +Y. Place the model origin at the rider's simulation position so banking and turning feel centred. For imported assets, apply orientation and scale corrections when preparing the model.

Check the body and exhaust separately. Try passing close to a barrier and turning beside a wall. Wide wings or a long nose can make a safe pass look like a collision. Compare those moments with Classic from both camera views before deciding how to adjust the shape.

## Current models

These figures describe the current procedural geometry, including exhaust. They provide reference points for experiments.

| Model | Recognizable feature | Triangles | Meshes |
| --- | --- | ---: | ---: |
| Classic | Compact body and single jet | 56 | 5 |
| Viper | Swept fins and twin ion streams | 1,208 | 5 |
| Manta | Crescent wings and broad exhaust ribbon | 1,604 | 5 |
| Hammerhead | Blunt nose and exposed turbine rings | 1,752 | 5 |

## Performance experiments

Mesh and material counts are diagnostics. Leave budgets open until measurements on representative phones and laptops support a limit.

Compare a new model with an existing one under the same conditions. Use the same device, resolution, camera and barrier density. Try a full 12-rider room with repeated models, then a mixed lineup. Include simultaneous boosts and several round resets.

Record frame times, draw calls, triangles and memory trends. Check for pauses on first appearance and for memory growth after repeated rounds. If performance drops, investigate the expensive part before simplifying the design. Transparent effects, material changes and geometry can each contribute differently.

## How a model fits into the game

- [Vehicle registry and protocol](packages/shared/src/protocol.ts) pairs stable vehicle IDs with display names. The lobby picker reads this list. Existing IDs can stay stable when names change.
- [Vehicle builders](apps/client/src/engine/vehicles.ts) create Three.js models and cache templates. The current builders generate geometry in code. A future GLB loader could prepare a template for the same renderer.
- [Arena scene](apps/client/src/engine/ArenaScene.ts) uses the vehicle factory for lobby previews and gameplay. Share immutable geometry between riders and isolate materials that change with colour or boost. Dispose of rider-specific resources when the round ends.
- [Room manager](packages/shared/src/roomManager.ts) accepts selections in the lobby and synchronizes them with other players. The server only needs the model ID and player colour.

For a new model, try two copies in different colours and boost one at a time. Check that the other rider's appearance stays independent. Then check the lobby preview, countdown, late join, next round and return to lobby. The [multiplayer tests](packages/shared/test/messageLimits.test.mjs) cover selection and synchronization.
