import { test } from 'node:test';
import { checkTeacher } from './teacher.ts';

test('учитель доезжает в трафике, без нарушений', () => checkTeacher(0, 57));
