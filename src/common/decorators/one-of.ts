import { applyDecorators } from '@nestjs/common';
import { registerDecorator, ValidateIf, ValidationArguments } from 'class-validator';

const given = (body: object, properties: readonly string[]): string[] =>
  properties.filter((property) => (body as Record<string, unknown>)[property] !== undefined);

/**
 * For each of the properties that say the same thing in different ways: a request carries exactly
 * one of them. The other validators of the property run when it is the one that came.
 */
export function OneOf(properties: readonly string[]): PropertyDecorator {
  const isTheOnlyOne: PropertyDecorator = (target, propertyName) =>
    registerDecorator({
      name: 'oneOf',
      target: target.constructor,
      propertyName: String(propertyName),
      constraints: [properties],
      validator: {
        validate: (_value: unknown, { object }: ValidationArguments): boolean =>
          given(object, properties).length === 1,
        defaultMessage: (): string => `Exactly one of ${properties.join(', ')} is expected`,
      },
    });

  return applyDecorators(
    ValidateIf(
      (body: object, value: unknown) => value !== undefined || given(body, properties).length === 0,
    ),
    isTheOnlyOne,
  );
}
