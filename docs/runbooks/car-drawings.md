# Car drawings

A car without a photo gets a drawing: its own model and generation if we have one, otherwise its body type, otherwise a covered car. The code is in `edge/apps/marketing/src/components/stand-in/`.

## Add a drawing

1. Pick the model that covers the most cars without a photo. Check how its name is stored, because yards spell names differently (`RAM1500`, `Ram Pickup`).
2. Add the shape to `models/<make>.ts` under `<name>-<first year>`. One unit is about 0.67 inch. The ground is at `y = 100` and the nose points left. Take length, wheelbase and height from published figures.
3. Look at real side photos while you draw. The usual mistake is a windshield too far back, which makes the hood too long. Never trace a photo or drawing, and leave out badges and lettering.
4. Add the rule to `drawing-index.ts`: name pattern, first and last year, body. If another make sells the same car, add a rule there with the drawing's id as the last item instead of drawing it twice.
5. For a new make, add its file to `drawing-files.ts` and `load-art.ts`.
6. In `edge/`, run `bun test apps/marketing/src/components apps/hosted/cloud/src/stand-ins.test.ts`. The second file uses real drawings as examples, so it fails when one of those is removed.

Pickups: a crew cab drawing uses the body `crew`, which only applies when the VIN states a crew cab. Any other pickup drawing has an extended cab and no rear door handle.

## Test it before release

A car drawn wrong is worse than a plain one, so only release drawings that others recognize.

1. Put similar cars in fixed groups, such as midsize sedans, with the other generations of each model in the same group. Groups need at least 10 cars. Fill small groups with real models we have not drawn.
2. For each drawing, make a list of 8: the right car and 7 picked **at random** from its group. Shuffle it.
3. Show the drawings in one color and at one width, without titles. Mix in some that passed before.
4. **Check the lists first.** Give them to someone without the drawings. They should get about 1 in 8 right. If they do clearly better, the lists give the answer away and the test proves nothing.
5. Ask three reviewers who have not seen the drawings. Two of three must be right. If it is exactly two, ask three more and require 4 of 6.
6. A miss gets one redraw. After a second miss, or no right answer at all, the car keeps its body type.

Do not choose the 7 other cars by hand. The first version of this test listed the right car with its closest rivals and other generations. Two solvers who saw no drawing got 155 and 156 of 160 right, so every result had to be thrown out.

A second check is to show the drawing next to two real side photos of the same body type and era. Use each photo as often for the right answer as for the wrong one, and check it without the drawings too (about 1 in 2). It is easier than the list, so use it in addition, not instead.

## Results on December 27, 2026

Reviewers were AI agents, not people.

| Test                                     | Right    | By chance | Without the drawing |
| ---------------------------------------- | -------- | --------- | ------------------- |
| Pick from 8, first round of 171 drawings | 86%      | 12.5%     | 30 of 171           |
| Two photos, 32 drawings                  | 96 of 96 | 50%       | 17 of 32            |

One round is not exact: when 10 drawings that had passed were tested again, 4 failed. Drawings tested twice were judged on all six answers.
