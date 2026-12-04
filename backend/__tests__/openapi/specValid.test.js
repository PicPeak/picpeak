/**
 * The generated OpenAPI document is valid. Response descriptions are YAML
 * flow mappings in the route annotations: an unquoted comma splits one into
 * an extra property, which makes the whole document invalid for clients that
 * validate it (seen with the v1 categories route).
 */
const SwaggerParser = require('@apidevtools/swagger-parser');
const specModule = require('../../src/openapi/spec');

const buildSpec = () => (specModule.getOpenApiSpec || specModule.default || specModule)();

describe('OpenAPI spec', () => {
  it('validates', async () => {
    await expect(SwaggerParser.validate(JSON.parse(JSON.stringify(buildSpec())))).resolves.toBeTruthy();
  });

  it('documents the v1 upload categories route', () => {
    const paths = buildSpec().paths;
    const route = paths['/events/{id}/categories'] || paths['/api/v1/events/{id}/categories'];
    expect(route && route.get).toBeTruthy();
  });
});
