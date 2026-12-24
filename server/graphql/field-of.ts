import { type GraphQLField, GraphQLObjectType, type GraphQLSchema } from "graphql";

/**
 * Finds a field of an object type, to give it a resolver.
 *
 * @param schema - The schema.
 * @param typeName - The type.
 * @param fieldName - The field.
 * @returns The field.
 * @throws If the schema has no such type or field: its SDL and the code disagree.
 */
export function fieldOf(
  schema: GraphQLSchema,
  typeName: string,
  fieldName: string,
): GraphQLField<unknown, unknown> {
  const type = schema.getType(typeName);
  const field = type instanceof GraphQLObjectType ? type.getFields()[fieldName] : undefined;
  if (!field) {
    throw new Error(`the GraphQL schema has no ${typeName}.${fieldName}`);
  }
  return field;
}
