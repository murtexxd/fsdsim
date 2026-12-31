import { clamp } from './math.ts';

/** Команда водителя. Руль и педали в [-1, 1]. */
export interface Action {
  /** + вправо, - влево. */
  steer: number;
  /** + газ, - тормоз (после остановки задний ход). */
  throttle: number;
  /** Ручник: блокирует задние колёса, машину заносит. */
  handbrake?: boolean;
}

export interface VehicleParams {
  length: number;
  width: number;
  wheelbase: number;
  maxSteer: number;
  steerRate: number;
  /** кг и кг·м² */
  mass: number;
  inertia: number;
  /** От центра масс до передней оси и высота центра масс, м. */
  frontAxle: number;
  centerHeight: number;
  /** Коэффициент трения шин об асфальт и траву. */
  gripRoad: number;
  gripOffRoad: number;
  /** Жёсткость шин. Спереди меньше, поэтому на пределе машину сносит наружу, а не разворачивает. */
  stiffnessFront: number;
  stiffnessRear: number;
  /** Наибольший момент мотора, Н·м, передачи с учётом главной пары и радиус колеса, м. */
  torque: number;
  gears: readonly number[];
  wheelRadius: number;
  /** Какую долю сцепления передних колёс контроль тяги отдаёт разгону. */
  traction: number;
  /** Сила сопротивления воздуха на (м/с)², Н. */
  airDrag: number;
  reverseAccel: number;
  maxReverseSpeed: number;
}

export const DEFAULT_VEHICLE: VehicleParams = {
  length: 4.2,
  width: 1.8,
  wheelbase: 2.6,
  maxSteer: 0.6,
  steerRate: 2.2,
  mass: 1350,
  inertia: 2100,
  frontAxle: 1.22,
  centerHeight: 0.52,
  gripRoad: 1.06,
  gripOffRoad: 0.53,
  stiffnessFront: 10,
  stiffnessRear: 12.5,
  torque: 205,
  gears: [14.6, 8.5, 5.8, 4.35, 3.45, 2.85],
  wheelRadius: 0.31,
  traction: 0.75,
  airDrag: 0.4,
  reverseAccel: 3,
  maxReverseSpeed: 6,
};

/** Наша машина: те же размеры и шины, что у остальных, но мотор сильнее и колёса меньше буксуют на старте. */
export const OWN_VEHICLE: VehicleParams = { ...DEFAULT_VEHICLE, torque: 275, traction: 0.92 };

export interface Pose {
  x: number;
  y: number;
  /** Радианы: 0 смотрит вдоль +x, рост по часовой стрелке на карте. */
  heading: number;
  /** Угол передних колёс, рад. */
  steer: number;
  /** Высота дороги под машиной, м, и подъём вдоль неё, рад. В городе везде ноль. */
  z?: number;
  slope?: number;
}

/** Во сколько раз на этой скорости (м/с) машина поворачивает слабее, чем стоят колёса: шины уводит. */
export function understeer(speed: number): number {
  return 1 + (speed * speed) / 1560;
}

const GRAVITY = 9.81;
const SUBSTEPS = 2;
/** Больший угол заноса стабилизация гасит, рад. */
const STABLE_DRIFT = 0.07;
const IDLE_RPM = 850;
const MAX_RPM = 6500;
const SHIFT_SECONDS = 0.2;
/** Медленнее первой скорости колёса катятся без скольжения, быстрее второй работают только силы шин, м/с. */
const ROLLING = { from: 3, to: 6 };
/** За сколько секунд мотор набирает и сбрасывает тягу, а тормоза давление. */
const RESPONSE = { engine: 0.13, brakes: 0.07 };
/** Шина даёт боковую силу не сразу, а прокатившись столько метров. */
const RELAXATION = 0.35;
/** Перегруженная шина держит хуже: насколько падает коэффициент трения, когда нагрузка на ось вдвое больше обычной и при боковом ускорении 1 g. */
const LOAD = { axle: 0.12, side: 0.05 };
/** Круче дороги не бывает, рад: дальше это уже край насыпи, а не уклон. */
const MAX_SLOPE = 0.12;
/** Медленнее этого без педалей машину на уклоне держат тормоза, м/с. */
const HOLD_SPEED = 0.5;
/** Кузов на пружинах: крен и клевок на 1 м/с², рад, частота и затухание. */
const SPRINGS = { roll: 0.0075, pitch: 0.0048, rate: 8.5, damping: 0.45 };

/**
 * Автомобиль: мотор с коробкой, шины с пределом сцепления, перенос веса при разгоне, торможении и в поворотах.
 * В поворотах каждая ось держит дорогу по своей нагрузке, поэтому машину может снести или занести.
 */
export class Vehicle {
  readonly params: VehicleParams;
  x = 0;
  y = 0;
  heading = 0;
  z = 0;
  slope = 0;
  /** Скорость вдоль кузова, м/с. */
  speed = 0;
  /** Скорость вбок, + вправо, м/с. */
  slide = 0;
  /** Скорость поворота, рад/с. */
  yawRate = 0;
  steer = 0;
  /** 0 это задняя передача. */
  gear = 1;
  rpm = IDLE_RPM;
  /** Насколько шины близки к пределу сцепления: 1 и больше значит, что машина скользит. */
  slip = 0;
  /** Крен вправо и подъём носа, рад. Только для картинки. */
  roll = 0;
  pitch = 0;
  private rollRate = 0;
  private pitchRate = 0;
  private shifting = 0;
  accel = 0;
  /** Газ и тормоз, которые уже дошли до колёс, от 0 до 1. */
  private gas = 0;
  private brake = 0;
  /** Боковые силы осей сейчас, Н. */
  private sideFront = 0;
  private sideRear = 0;
  /** Сколько ещё секунд после удара машину может разворачивать и на малой скорости. */
  private loose = 0;

  constructor(params: VehicleParams = DEFAULT_VEHICLE) {
    this.params = params;
  }

  place(x: number, y: number, heading: number, z = 0): void {
    this.z = z;
    this.slope = 0;
    this.x = x;
    this.y = y;
    this.heading = heading;
    this.speed = this.slide = this.yawRate = this.steer = this.accel = this.slip = 0;
    this.roll = this.pitch = this.rollRate = this.pitchRate = this.shifting = this.loose = 0;
    this.gas = this.brake = this.sideFront = this.sideRear = 0;
    this.gear = 1;
    this.rpm = IDLE_RPM;
  }

  copyPose(out: Pose): Pose {
    out.x = this.x;
    out.y = this.y;
    out.heading = this.heading;
    out.steer = this.steer;
    out.z = this.z;
    out.slope = this.slope;
    return out;
  }

  step(action: Action, onRoad: boolean, dt: number): void {
    const p = this.params;
    const steerTarget = clamp(action.steer, -1, 1) * p.maxSteer;
    this.steer += clamp(steerTarget - this.steer, -p.steerRate * dt, p.steerRate * dt);
    const throttle = clamp(action.throttle, -1, 1);
    const handbrake = action.handbrake ?? false;
    this.shift(Math.max(throttle, 0), dt);
    const before = this.speed;
    for (let i = 0; i < SUBSTEPS; i++) this.integrate(throttle, handbrake, onRoad, dt / SUBSTEPS);
    this.spring((this.speed - before) / dt, this.speed * this.yawRate, dt);
  }

  /** Удар: импульс (jx, jy), Н·с, в точке города. */
  push(jx: number, jy: number, atX: number, atY: number): void {
    const { mass, inertia } = this.params;
    const cos = Math.cos(this.heading);
    const sin = Math.sin(this.heading);
    this.speed += (jx * cos + jy * sin) / mass;
    this.slide += (jy * cos - jx * sin) / mass;
    this.loose = 0.2;
    this.yawRate += ((atX - this.x) * jy - (atY - this.y) * jx) / inertia;
  }

  /** Скорость точки кузова в координатах города. */
  velocityAt(atX: number, atY: number): { x: number; y: number } {
    const cos = Math.cos(this.heading);
    const sin = Math.sin(this.heading);
    return {
      x: this.speed * cos - this.slide * sin - this.yawRate * (atY - this.y),
      y: this.speed * sin + this.slide * cos + this.yawRate * (atX - this.x),
    };
  }

  private integrate(throttle: number, handbrake: boolean, onRoad: boolean, dt: number): void {
    const p = this.params;
    const v = this.speed;
    const grip = onRoad ? p.gripRoad : p.gripOffRoad;
    const weight = p.mass * GRAVITY;
    const rearAxle = p.wheelbase - p.frontAxle;
    // При торможении вес уходит на передние колёса, при разгоне на задние.
    const transfer = (p.mass * this.accel * p.centerHeight) / p.wheelbase;
    const lean = LOAD.side * Math.min(((v * this.yawRate) / GRAVITY) ** 2, 1);
    const limitFront = axleGrip(grip, (weight * rearAxle) / p.wheelbase, -transfer, lean);
    const limitRear = axleGrip(grip, (weight * p.frontAxle) / p.wheelbase, transfer, lean);

    // Силы вдоль машины. Антиблокировка и контроль тяги не дают колёсам сорваться.
    const braking = (throttle < 0 && v > 0.1) || (throttle > 0 && v < -0.1);
    this.gas += ((braking ? 0 : Math.max(throttle, 0)) - this.gas) * Math.min(dt / RESPONSE.engine, 1);
    this.brake += ((braking ? Math.abs(throttle) : 0) - this.brake) * Math.min(dt / RESPONSE.brakes, 1);
    let front = 0;
    let rear = 0;
    if (braking) {
      const wanted = this.brake * weight * 0.98;
      const share = limitFront / (limitFront + limitRear);
      front = -Math.sign(v) * Math.min(wanted * share, limitFront * 0.96);
      rear = -Math.sign(v) * Math.min(wanted * (1 - share), limitRear * 0.96);
    } else if (throttle >= 0) {
      front = clamp(this.engineForce(this.gas), -limitFront * p.traction, limitFront * p.traction);
    } else {
      front = throttle * p.mass * p.reverseAccel * (1 - Math.max(-v, 0) / p.maxReverseSpeed);
    }
    if (handbrake) rear = -Math.sign(v) * limitRear * 0.8;

    const steering = Math.cos(this.steer);
    const rolling = p.mass * (onRoad ? 0.13 : 0.6) + p.airDrag * v * v;
    const force = front * steering + rear;
    let next = v + (force / p.mass) * dt;
    if ((braking || handbrake) && next * v < 0) next = 0;
    // Сопротивление всегда гасит скорость и никогда не меняет её знак.
    next = Math.sign(next) * Math.max(Math.abs(next) - (rolling / p.mass) * dt, 0);
    // В гору машина теряет скорость, с горы набирает. Почти стоящую без педалей держат тормоза, иначе она скатилась бы с моста.
    if (throttle !== 0 || Math.abs(v) > HOLD_SPEED) next -= GRAVITY * Math.sin(clamp(this.slope, -MAX_SLOPE, MAX_SLOPE)) * dt;

    // Поперёк: угол увода каждой оси даёт силу, но не больше той, что осталась от разгона и торможения.
    const along = Math.max(Math.abs(v), ROLLING.from);
    const alphaFront = this.steer * Math.sign(v || 1) - Math.atan2(this.slide + p.frontAxle * this.yawRate, along);
    const alphaRear = -Math.atan2(this.slide - rearAxle * this.yawRate, along);
    const settle = Math.min((along * dt) / RELAXATION, 1);
    this.sideFront += (tire(alphaFront, p.stiffnessFront) * spare(limitFront, front) - this.sideFront) * settle;
    this.sideRear += (tire(alphaRear, p.stiffnessRear) * (handbrake ? 0.35 * limitRear : spare(limitRear, rear)) - this.sideRear) * settle;
    const { sideFront, sideRear } = this;
    this.slip = Math.max(Math.hypot(sideFront, front) / limitFront, Math.hypot(sideRear, rear) / limitRear) * Math.min(Math.abs(v) / ROLLING.to, 1);
    let slide = this.slide + ((sideFront * steering + sideRear) / p.mass - v * this.yawRate) * dt;
    let yaw = this.yawRate + ((p.frontAxle * sideFront * steering - rearAxle * sideRear) / p.inertia) * dt;
    next += (this.slide * this.yawRate - (sideFront * Math.sin(this.steer)) / p.mass) * dt * blend(v);

    // Стабилизация (ESP): притормаживает отдельные колёса, когда машину начинает разворачивать. Ручник её отключает.
    if (!handbrake) {
      const most = (grip * GRAVITY * 0.95) / Math.max(Math.abs(v), ROLLING.from);
      yaw += (clamp(yaw, -most, most) - yaw) * Math.min(dt * 14, 1) * blend(v);
      const drift = Math.atan2(slide, Math.max(Math.abs(v), 1)) * Math.sign(v || 1);
      yaw += Math.sign(drift) * Math.max(Math.abs(drift) - STABLE_DRIFT, 0) * 9 * dt * blend(v);
    }

    // На малой скорости углы увода теряют смысл: колёса просто катятся, куда повёрнуты.
    this.loose = Math.max(this.loose - dt, 0);
    const rolls = this.loose > 0 ? 0 : 1 - blend(v);
    if (rolls > 0) {
      const turn = (next * Math.tan(this.steer)) / p.wheelbase;
      yaw += (turn - yaw) * rolls;
      slide += ((turn * p.wheelbase) / 2 - slide) * rolls;
    }
    this.accel += ((next - v) / dt - this.accel) * Math.min(dt * 12, 1);
    this.speed = next;
    this.slide = slide;
    this.yawRate = yaw;

    const cos = Math.cos(this.heading + (yaw * dt) / 2);
    const sin = Math.sin(this.heading + (yaw * dt) / 2);
    this.x += (cos * next - sin * slide) * dt;
    this.y += (sin * next + cos * slide) * dt;
    this.heading += yaw * dt;
  }

  /** Тяга на колёсах, Н. Без газа мотор слегка тормозит. */
  private engineForce(throttle: number): number {
    const p = this.params;
    const ratio = p.gears[Math.max(this.gear, 1) - 1];
    // Горб кривой момента около 4200 об/мин.
    const t = (this.rpm - 4200) / 4200;
    const torque = this.rpm > MAX_RPM ? 0 : p.torque * (1 - 0.55 * t * t);
    const pull = this.shifting > 0 ? 0.35 : 1;
    const drag = this.speed > 1.5 ? 10 + 0.006 * this.rpm : 0;
    return ((throttle * torque * pull - (1 - throttle) * drag) * ratio * 0.9) / p.wheelRadius;
  }

  /** Автоматическая коробка: чем сильнее газ, тем дольше держит передачу. */
  private shift(gas: number, dt: number): void {
    const p = this.params;
    this.shifting = Math.max(this.shifting - dt, 0);
    if (this.speed < -0.1) this.gear = 0;
    else if (this.gear === 0) this.gear = 1;
    const rpmIn = (gear: number) => ((Math.abs(this.speed) / p.wheelRadius) * p.gears[Math.max(gear, 1) - 1] * 60) / (2 * Math.PI);
    if (this.gear > 0 && this.shifting === 0) {
      const up = 2300 + 3900 * gas;
      const wanted = rpmIn(this.gear);
      if (wanted > up && this.gear < p.gears.length) this.change(1);
      else if (this.gear > 1 && wanted < 1200 + 1900 * gas && rpmIn(this.gear - 1) < up * 0.93) this.change(-1);
    }
    // На старте сцепление проскальзывает, и мотор крутится быстрее колёс.
    const target = Math.max(rpmIn(this.gear), IDLE_RPM + 1700 * gas);
    this.rpm += (target - this.rpm) * Math.min(dt * 18, 1);
  }

  private change(by: number): void {
    this.gear += by;
    this.shifting = SHIFT_SECONDS;
  }

  private spring(along: number, aside: number, dt: number): void {
    const { rate, damping } = SPRINGS;
    this.rollRate += (rate * rate * (-aside * SPRINGS.roll - this.roll) - 2 * damping * rate * this.rollRate) * dt;
    this.pitchRate += (rate * rate * (clamp(along, -12, 12) * SPRINGS.pitch - this.pitch) - 2 * damping * rate * this.pitchRate) * dt;
    this.roll = clamp(this.roll + this.rollRate * dt, -0.12, 0.12);
    this.pitch = clamp(this.pitch + this.pitchRate * dt, -0.08, 0.08);
  }
}

/** Боковая сила шины в долях предела (формула Пацейки): растёт с углом увода, а после пика немного падает. */
function tire(alpha: number, stiffness: number): number {
  return Math.sin(1.3 * Math.atan(stiffness * alpha));
}

/** Сколько всего силы держит ось, Н: растёт с нагрузкой, но медленнее неё. */
function axleGrip(grip: number, rest: number, transfer: number, lean: number): number {
  const load = Math.max(rest + transfer, (rest + Math.abs(transfer)) * 0.1);
  return grip * load * (1 - LOAD.axle * (load / rest - 1) - lean);
}

/** Сколько сцепления осталось на поворот, если часть занята тягой или торможением. */
function spare(limit: number, used: number): number {
  return Math.sqrt(Math.max(limit * limit - used * used, 0.12 * limit * limit));
}

function blend(speed: number): number {
  return clamp((Math.abs(speed) - ROLLING.from) / (ROLLING.to - ROLLING.from), 0, 1);
}
