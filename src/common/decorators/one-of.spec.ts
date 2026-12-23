import { plainToInstance } from 'class-transformer';
import { IsString, validateSync } from 'class-validator';

import { OneOf } from './one-of';

class Body {
  @OneOf(['id', 'name'])
  @IsString()
  id?: string;

  @OneOf(['id', 'name'])
  @IsString()
  name?: string;
}

describe('OneOf', () => {
  const refused = (plain: object): string[] =>
    validateSync(plainToInstance(Body, plain)).map((error) => error.property);

  it('takes either', () => {
    expect(refused({ id: 'a' })).toEqual([]);
    expect(refused({ name: 'a' })).toEqual([]);
  });

  it.each([
    ['neither', {}, ['id', 'name']],
    ['both', { id: 'a', name: 'b' }, ['id', 'name']],
    ['one beside a null', { id: 'a', name: null }, ['id', 'name']],
    ['one that its own validators refuse', { id: 1 }, ['id']],
  ])('refuses %s', (_case, plain, properties) => {
    expect(refused(plain)).toEqual(properties);
  });
});
