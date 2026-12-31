# Neuroracing

A car simulator set in a city with traffic, pedestrians and traffic lights. The driver can be you, a rule-based autopilot, or a neural network that sees only four cameras and an imprecise GPS.

You need Node 22.18 or newer, and [uv](https://docs.astral.sh/uv/) for training.

```bash
npm install
npm run dev      # the app and training
npm test         # simulation tests
npm run bench    # simulation speed without graphics
```

The interface is in Russian. This README gives the original label in brackets the first time it mentions a button or a window.

## Controls

| Key | Action |
| --- | --- |
| WASD or arrows | drive; you take over immediately |
| Space | brake |
| Shift | handbrake; at speed it breaks the car into a slide |
| G | turn Hurry on or off |
| T | autopilot or manual driving |
| N / M | network that follows the rules / network that drives like you |
| H | put the car on the highway |
| B | put the car on the autobahn |
| L | put the car on a Landstraße |
| V | 3D, cabin, 2D or the network's view |
| R / P | reset / pause |
| X | weaving |
| 1–7 | open or close a window; Esc closes the top one |
| Mouse | rotates and zooms the 3D view; drags the map, and the wheel zooms it |

The top bar holds what you always need: view, driver, time speed and pause. Everything else is in windows, whose buttons are on the side (at the bottom on a narrow screen): Driving («Вождение»), Traffic («Трафик»), City («Город»), Training («Обучение»), Vision («Зрение»), Screens («Экраны») and Keys («Клавиши»). Drag a window by its header. The browser remembers the settings and window positions.

## Training the network

Everything happens in the app, in the Training window. It also shows how much has been recorded, how each epoch ended and the results of past exams. There are two models; they are stored separately and do not affect each other. Recordings go to `data/`, about 100 MB per minute. A new model cannot read recordings made with old cameras: if you changed the cameras, move those files into a folder inside `data/`, where the program does not look.

**Like me («Как я»).** Learns only from `human-*` files.

1. Press “Drive and train” («Кататься и обучить») and drive around.
2. Press the red “Stop and train” («Стоп и обучить») button at the top. When training finishes, the model takes the wheel by itself.

It copies your whole style: running red lights, driving into oncoming traffic, speeding. The seconds before a crash and before hitting a person are cut out. The minimum is 2 minutes, but good results start at 15–20 minutes in which every habit is shown many times. Recordings add up. To make it forget the old ones, delete `data/human-*`. Its vision (what roads, cars and traffic lights look like) comes from the rules model, while its decisions are learned from scratch.

**By the rules («По правилам»).** Learns from the autopilot.

1. “Record examples” («Записать примеры»), where an hour of driving is enough, then “Train” («Обучить»).
2. “Fix mistakes” («Исправить ошибки»): the network drives, the autopilot shows what would have been right, and then it trains. Repeat for as long as the exam result improves.

“Exam” («Проверить»): 20 trips through cities that were not used in training.

From the terminal:

```bash
uv run --project training python training/train.py --profile rules --fresh
```

Without `--fresh`, training continues from the previous weights. If that file is missing, the weights are extracted from the ready-made `driver.onnx` (`training/restore.py`), so you can keep training the network from this repository right away. On Windows with an NVIDIA graphics card everything runs on the card: `uv sync` installs PyTorch with CUDA by itself.

## What the network sees

- Frames from four cameras. The front one sits under the roof behind the windshield, 256×112, with a 92° field of view. The side ones are in the mirrors, 96×48, and the rear one is 192×96, with fields of view of 100–106°. Together they see everything around the car. The middle of the front frame is also taken at four times the sharpness, 256×96, which shows distant cars and the bend of the road. That is the same camera, not a fifth one.
- The navigator (`NAV_INPUTS` in `src/sensors/navigator.ts`): speed and heading from GPS, the next turn and the distance to it.

GPS (`src/sensors/gps.ts`) is off by 2–4 metres, the error drifts slowly, the heading is lost at low speed, and the signal sometimes disappears. The navigator knows only the road network. The network finds lanes, traffic lights, cars and people through the cameras.

Only the autopilot that teaches the network has exact coordinates. In the dataset they are in the `expert` and `motion` columns: the correct answer is computed from them, and they never reach the network's input.

The network also receives a driving style (`style`: aggression, rule breaking and the number of the lane it is in, counted from the right).

The network outputs steering, a desired speed, and where to change lanes on the highway and autobahn (`lane`: 1 left, 0 right, 0.5 stay). `throttleFor` turns these into throttle and brake.

## Through the network's eyes

This screen («Глазами сети») shows what the network understood from the cameras: the road, markings, cars, people, traffic lights in their places, free parking spots, its own trajectory and its desired speed. The screen (`src/render2d/perceptionView.ts`) takes nothing about the road or other cars from the simulator.

Everything except the marking lines is the network's direct answer. The network answers in half-metre cells while a line is 16 cm wide, so its own markings come out thick and ragged. An ordinary algorithm finds the exact position of the lines in the same camera frames (`src/neural/paintMap.ts`, in a separate thread): narrow bright stripes are projected onto the ground using the known camera positions and refined as the car moves. They are drawn only where the network sees road and markings. This does not affect driving. Turn smoothing off to see the network's raw markings.

The “What it sees” («Что она видит») switch on this screen shows the network's input: the frames from the four cameras at the network's own resolution (front 256×112, its enlarged middle 256×96, rear 192×96, sides 96×48), the front camera frame from 0.3 s earlier, the navigator, and the numbers it gets from the navigator (`src/ui/netInput.ts`). These are the same bytes that went into the model. The map itself is not an input; it is shown only for illustration.

The screen's camera moves smoothly by itself (`src/neural/eyeCamera.ts`):

- At junctions and in tight turns it rises and looks down like a map, so that the kerbs are visible.
- On a Landstraße it stays low behind the car, and on the autobahn it flies further back. On any road it pulls back if the network sees a car far ahead.
- In reverse it turns 180° and shows what is behind the car, with coloured trajectory bands.
- While parking it looks straight down from close up. Once the car has been parked for a couple of seconds, it flies around and shows the car from the front at an angle. The outside 3D camera does the same. `src/parking/parkingWatch.ts` detects parking.

The camera learns about the road and the next turn from the navigator, about parking from `parkingWatch.ts`, and the rest from the network's answers. Your own car on this screen is the same model as in 3D (`src/render3d/carPortrait.ts`).

Assistants on this screen warn about danger (`src/neural/assistants.ts` decides, `src/render2d/assistantView.ts` draws). They use only the network's answer as shown on the screen and the car's own speed, so they make the same mistakes as the network. They never affect driving. Turn them off with “Warn about danger” («Предупреждать об опасности») in the Vision window.

| Warning | When | What you see |
|---|---|---|
| Lane | drifting onto a line without a planned lane change | the line blinks red |
| Pedestrian | someone is on your path or walking onto it | the camera zooms in fast, the person blinks red |
| Brake | only hard braking will stop you behind the car ahead | zoom, the car blinks red, the gap shrinks in bars |
| Crossing car | a car is about to cross your path | zoom, arrows show where it is going |
| Red light | red ahead while you are moving | a glowing stop line and the distance |
| Cutting in | a neighbour drifts into your lane | the car turns amber, arrows lead into your lane |
| Side taken | you or the network move towards a car beside you | waves from your side, the car blinks |
| Catching up | a much faster car behind | arrows run along its lane |
| Distance | less than 0.75 s to the car ahead at speed | bars between the cars, the gap in seconds |
| Too fast | the network would drive much slower than you | the path turns orange, a suggested speed |
| Parking sensors | parking, reversing or creeping up to something | coloured segments around the car, metres to the nearest obstacle |

`src/neural/laneLines.ts` finds the lane lines in the network's marking layer, and `src/neural/sonar.ts` measures the distances for the parking sensors. A new warning is a line in `DANGERS`, a rule in `Assistants` and a drawing in `assistantView.ts`.

The screen remembers what you have already passed: `src/render2d/groundPicture.ts` keeps the road and lines anchored to the city, up to 50 m around the car. The network itself does not get this memory.

The network answers 10 times a second, and the answers jitter a little. `src/neural/steadyScene.ts` combines them into a calm picture: objects and the road are anchored to the ground, move with the car between answers, and corrections are played out smoothly. This hides the network's brief mistakes. To see every answer as it is, turn off “Smooth out jitter” («Сглаживать дёргания») in the Vision window. Smoothing does not affect driving.

Besides trips, “Record examples” also takes single shots: the car is placed at a random spot and a random angle (`src/neural/snapshots.ts`). These train only vision. Without them the network sees parking spots only along its lane and gets confused when the car stands at an angle.

The top-down view and the traffic light signal are separate network outputs, `birds_eye` and `light`. The top-down view reaches 56 m ahead, 12 m behind and 16 m to each side. For speed there is a second, coarse map with one-metre cells (`far_view` and `far_objects`, with sizes in `FAR` in `src/sensors/viewGrid.ts`): 120 m ahead, 50 m behind and 32 m to each side. It lets the network see autobahn curves, distant cars ahead and cars catching up from behind in good time. These are the network's answers based on the same four cameras, not its input.

The network names cars and people one by one in the `objects` output: where the centre is, which way it faces and how fast it moves (`src/neural/objects.ts`). It is not required to find a car hidden behind another car or a building. On the screen each car is tracked by a Kalman filter (`src/neural/motionFilter.ts`): it trusts the distance less when a car is far away, so cars do not jump. These outputs learn from the correct answers in `src/sensors/birdsEye.ts` and `src/sensors/objects.ts`, which are written only to the autopilot and mistake-fixing files.

Steering and speed are computed from the same camera features, but not from the top-down picture itself. A safety layer (`src/neural/keepDistance.ts`) follows the detected cars and people on its own (`src/neural/watch.ts`): it works out their speed from their movement and brakes if paths are going to cross.

The network runs on two cores, which is why the server sends COOP and COEP headers (`vite.config.ts`). The “like me” model takes its vision from the rules model, so it is worth training again after you train the rules model.

When a person or the autopilot is driving, the screen shows what the rules model sees. In the Vision window you can hide layers you do not need and see what the network is thinking right now.

## Highway

A ring highway runs around the city: two lanes in each direction with a barrier in the middle (`src/world/highway.ts`). It has no traffic lights or crossings, and you can only enter and leave it by turning right. A button in the Traffic window or the H key puts the car straight there.

The autopilot drives at about 90 km/h, overtakes on the left, returns to the right lane well before its exit, and waits for a gap when joining. Traffic cars behave the same way.

Examples are recorded in turn in the city, on the highway, on the autobahn and on Landstraßen; the exam takes place in a city without the highway. At speed the network has a safety net (`src/neural/keepDistance.ts`): if the network itself sees a car right in front, its speed is limited. The safety net does not get the real positions of cars.

## Autobahn and Landstraßen

East of the city lies the countryside (`src/world/country.ts`): a ring autobahn with 3+3 lanes and a hard shoulder, about 10 km long, more than half of it straight and the rest long curves with a radius of about 650 m, plus two Landstraßen and two interchanges, Nord and Süd. A Landstraße crosses the autobahn on a bridge, and ramps connect them. Two roads lead there from the city, also crossing the highway on bridges. You can turn the countryside off in the City window.

These roads do not lie on the street grid: each lane is its own smooth line (`src/world/line.ts`) with a height. `RoadNetwork` numbers them after the city lanes, so routes, traffic and the navigator treat them like any others. Seen from above, a car on a bridge and a car under it are at the same point; their height, `vehicle.z`, tells them apart.

On the autobahn the autopilot and the network drive as fast as the car and the road allow: full throttle on straights (up to about 220 km/h), slowing before curves according to tyre grip. They choose a lane using only cars that the cameras can see: on the highway and autobahn the autopilot that teaches the network ignores cars that are hidden or too far away, otherwise the network would learn to guess. After a lane change the network does not go straight back. They overtake using all three lanes, move back to the right afterwards, and get into the right lane well before an exit.

The network learned from the autopilot and then corrected its own mistakes in two rounds of “the network drives, the autopilot corrects”. On the autobahn it averages 140–150 km/h, including curves and overtaking. In an exam of 24 trips of a minute and a half each there were no crashes. In the city it still runs a red light now and then.

## Driving style

The style and the two sliders in the Driving window affect the autopilot and the rules network (`src/control/style.ts`).

- **Aggression («Агрессивность»):** speed, sharpness and following distance. From 0.35 the driver weaves: it takes whichever highway lane is faster and overtakes on either side.
- **Rule breaking («Нарушения»):** speeding, and from 0.5 also running red lights if nobody is crossing.

Hurry is both sliders at maximum. Drivers give way to people at any setting. In the city nobody uses the oncoming lane to overtake.

The network decides which lane is better. The code only blocks a lane change if the network itself sees a car alongside, and moves the car right before an exit according to the navigator. It also stops the car for people and cars that the network sees in its path, and slows down before curves using the map. The “like me” model ignores the style.

### Autopilot weaving

A switch in the Driving window or the X key turns weaving («Шашки») on. It works only with the rule-based autopilot, and only on the highway with cars around. Ten times a second `src/control/weaver.ts` looks 9 seconds ahead and searches for a whole chain of lane changes together with the speed: the one that takes the car furthest with the least braking and the smoothest steering. That is why it aims for a gap from far away instead of braking right behind a car. Each lane change follows a smooth curve, and the steering knows its bend in advance. If there is no such chain, it drives carefully, as it would without weaving.

The path is visible on the network's screen: green for “Diving in” («Ныряю»), yellow for “Preparing to dive” («Готовлю нырок»; it will pass its neighbour first), red for “Blocked at the side” («Занято сбоку»). It is drawn relative to the traffic flow, so it passes between the cars where they are now. The autopilot takes the cars from the simulator, not from the network's answer.

You get the most weaving with the “For weaving” («Для шашек») traffic: the car starts on the highway, and the flow moves at about 54 km/h in a staggered pattern. The cars keep their lanes and do not join or leave, and your car stays on the highway too.

With weaving on, the window shows its settings: how fast to go, how much room to leave around cars and how sharply to change lanes. The Traffic window shows the distance between cars and the speed of the flow. Everything can be changed while driving. The defaults are `WEAVE_DEFAULTS` in `src/control/weaver.ts` and `SLALOM` in `src/traffic/types.ts`. This traffic is not used to train the network.

## Physics

`src/core/vehicle.ts`: a 1350 kg front-wheel-drive car with an engine and six gears.

- The lateral force of each axle follows the Pacejka formula and is limited by grip, which cornering, throttle and braking share.
- Weight shifts forward under braking and backward under acceleration. An overloaded tyre grips worse. Grip on grass is half as much.
- The engine and brakes do not respond instantly, and a tyre builds up lateral force after rolling about 35 cm.
- The car loses speed uphill and gains it downhill.
- There is anti-lock braking, traction control and stability control. The handbrake turns stability control off.
- An off-centre hit spins the car (`src/core/collision.ts`).
- Below 3 m/s the wheels roll without slipping, because precise parking needs that.

Traffic cars use the same physics. Your car (`OWN_VEHICLE`) has the same size, weight and tyres but a stronger engine: 0–100 km/h in 7.3 s instead of 9.1 s, and a top speed of about 245 km/h instead of 216 km/h.

## Street shapes

Choose “Varied” («Разные») or “Regular grid” («Ровная сетка») in the City window. With varied streets, some roads bend in an arc or an S-curve, and some corners are replaced with large arcs and diagonals across the block (`src/world/curves.ts`). Junctions, traffic lights and crossings stay at their grid positions, so the traffic rules are the same.

By default `generateCity` builds a regular grid, and the exam uses it. For recorded examples, half of the cities are built with curved streets. Before bends the navigator limits the network's speed (`bendSpeed`).

## World details

Only people see the street lamps, balconies, bushes, signs, sky, asphalt texture, tyre tracks, roadside gravel and barrier profiles (`src/render3d/roadDetails.ts`): they are on a separate layer (`src/render3d/surface.ts`), and surface textures are turned off for the car's cameras. The network sees the same simple world it was trained on. Cars, people and trees come in two versions: detailed for people (`carShape.ts`, `trafficMesh.ts`, `cityDetails.ts`, the `DETAIL_LAYER` layer) and simple for the cameras (the `SENSOR_LAYER` layer), so details can be added without retraining. Physics and lidar ignore these small things too, so you can drive through a lamp post on the pavement.

## Choosing a car

In the Driving window you can choose what to drive: the standard car, a Tesla Model 3 Performance or a BMW M4 Competition. Each has its own body (`src/render3d/sportShape.ts`, a smooth shell built with `skin.ts`) and its own cabin: the Tesla has no instrument cluster and shows the speed on its large screen, and the BMW has a curved display and an M steering wheel. Only what people see changes. Collision size, physics and the network's camera frames are the same for every car, otherwise the network would have to be retrained.

## Parking

Roads have two kinds of parking bays, parallel and perpendicular (`src/world/parking.ts`). Some of the spots are taken.

Open the network's view, or the cabin view, where the same screen is on the dashboard, and click a “P” spot. You can enter a perpendicular spot in reverse or nose first. “Leave” («Выехать») returns the car to its lane, and the autopilot drives on. Any driving key cancels parking.

The network finds the spot (the `slot` layer), and its position is refined as the car approaches. `src/neural/slotFinder.ts` looks for spot-sized rectangles on this layer: neighbouring spots merge in the network's answer, and a simple blob search missed them. A fixed algorithm in `src/parking` does the rest:

- `planner.ts` finds a path that includes reversing (Hybrid A* and Reeds–Shepp curves);
- `parkingAssist.ts` drives the car along the path, waits for people and cars, and stops at the target;
- `space.ts` checks whether the car fits. It knows the obstacles exactly, like parking sensors: this is the only thing that does not come from the network's answer.

Other cars wait to one side during the manoeuvre.

### Driving to a marker

Click any point on the large or small map: a blue marker appears there, and the selected driver, autopilot or network, drives to it. You can drag the map and the marker with the mouse; the crosshair on the right goes back to the car. The car picks a free spot straight away, within 140 m (close to the marker, but without an unnecessary loop), or further away if there are none. From the start the route leads to that spot. If the car is parked, it pulls out first. `src/parking/trip.ts` takes the free spots from the city map, not from the cameras. Any driving key cancels the trip.

## Traffic

Everything is set in the Traffic window. The presets are Empty («Пусто»), Normal («Обычно»), Dense («Плотно»), Rush hour («Час пик») and For weaving («Для шашек»), and the sliders under them set the exact numbers:

- **Cars on the autobahn, cars in the city, people:** how many to keep around your car. At full speed about 110 cars fit on the autobahn; a slower flow is denser.
- **Car speed («Скорость машин»):** 40–150% of the usual speed.
- **Pushy drivers («Наглых водителей»):** the share of drivers who go faster, keep closer and cut in.
- **Sudden braking («Резко тормозят без причины»)** and **breaking the rules («Нарушают правила»):** never, rarely or often.

These change while you drive: new cars arrive from a distance. This is how to test the autopilot and the network in hard conditions. Recording examples and the exam use the same traffic, so set it back to Normal before training or comparing exam results. The presets are `CROWDS` in `src/traffic/types.ts`.

Cars use the same rule-based autopilot. Someone who cannot reach the right lane before an exit drives past it, and oncoming cars let through a driver who has waited more than 20 seconds to turn left. Occasionally someone drives into the oncoming lane, runs a red light, or crosses on red or in the middle of a block. The rates are in `VIOLATION` in `src/traffic/types.ts`. Traffic exists only around your car, so its cost does not depend on the size of the city.

## Project structure

`core`, `world`, `parking`, `traffic`, `sensors`, `control` (except `keyboard.ts`) and `env` do not depend on the browser and run in Node.

| Folder | Contents |
| --- | --- |
| `src/core` | physics, collisions, the simulation step (60 Hz) |
| `src/world` | city, roads, routes, traffic lights, markings, parking bays |
| `src/parking` | automatic parking: path planning and driving the car |
| `src/traffic` | cars, pedestrians, violations |
| `src/sensors` | GPS, navigator, the correct top-down view for training, rays for debugging |
| `src/control` | keyboard and the rule-based autopilot |
| `src/neural` | neural driver, data collection, exam |
| `src/env` | `reset/step` environment, reward, dataset format |
| `src/render` | colours and the list of cars |
| `src/render3d`, `src/render2d` | graphics, cameras, map, GPS screen and the network's view |
| `src/app` | settings, the trip (`session.ts`), the picture (`stage.ts`) and what ties them together (`app.ts`) |
| `src/ui` | windows, buttons, gauges; each window has its own file in `src/ui/panels` |
| `server` | Vite plugin: saves recordings, starts training |
| `training` | Python: model, training, dataset reading |

Coordinates: x points right and y points down on the map, and the heading grows clockwise. Metres, seconds, radians.

## Extending it

- **New setting:** a line in `Values` and `DEFAULTS` in `src/app/settings.ts` (plus `CHOICES` for a list or `RANGES` for a slider), then one `slider`, `choice` or `toggle` line in the right window. Saving and validation already work. To react to it, use `settings.on([...], ...)`.
- **New window:** a file in `src/ui/panels` and a line in `src/ui/panels/index.ts`. The button, key and dragging come automatically.
- **New training step or model:** `TRAINING` in `src/neural/trainer.ts`. A new model also needs `Profile` in `api.ts`, a file in `neuralDriver.ts`, and a profile in `training/train.py` and `server/trainingServer.ts`.
- **Another number from the network's answer:** `READINGS` in `src/ui/panels/vision.ts`.
- **New key:** `hotkeys` in `src/app/app.ts`; it appears in the Keys window automatically.
- **Network architecture:** `training/model.py`. The input and output names must stay the same. The top-down grid is defined both there and in `src/sensors/viewGrid.ts`.
- **New numeric input:** `NAV_INPUTS` and `inputs` in `src/sensors/navigator.ts`. Old recordings will no longer work after that.
- **New body for traffic cars:** an outline in `SHAPES` in `src/render3d/carShape.ts`.
- **New car to drive:** a line in `CARS` in `src/render/cars.ts`, a body in `src/render3d/sportShape.ts` and a cabin trim in `TRIMS` in `src/render3d/cockpit.ts`.
- **New city detail:** `put(...)` in `src/render3d/cityDetails.ts`; it goes straight to the layer that the network's cameras do not see.
- **Frame size and cameras:** `SENSOR_FRAMES` and `MOUNTS` in `src/render3d/cameraRig.ts`. This requires new recordings and training from scratch.
- **Reward for reinforcement learning:** `src/env/reward.ts`. Hitting a person is penalised the most.
- **City:** `src/world/city.ts`.
