import { test } from 'node:test';
import { checkTeacher } from './teacher.ts';

test('учитель доезжает в трафике, когда другие нарушают', () => checkTeacher(1, 54));
