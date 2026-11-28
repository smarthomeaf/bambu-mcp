export const FIXTURE_ENV = {
  HA_TOKEN: "ha-token-abcdef123456",
  X1C_MAIN_SERIAL: "00M00A000000001",
  X1C_MAIN_CODE: "12345678",
  X1C_TWO_SERIAL: "00M00A000000002",
  X1C_TWO_CODE: "87654321",
  MCP_HTTP_TOKEN: "http-token-0123456789",
};

export const FIXTURE_YAML = `
homeAssistant:
  url: http://homeassistant.local:8123
  token: \${HA_TOKEN}
printers:
  - id: x1c-main
    name: Main X1C
    aliases: [main, left]
    model: x1c
    host: 192.0.2.10
    serial: \${X1C_MAIN_SERIAL}
    accessCode: \${X1C_MAIN_CODE}
  - id: x1c-two
    name: Second X1C
    aliases: [right]
    model: x1c
    serial: \${X1C_TWO_SERIAL}
    accessCode: \${X1C_TWO_CODE:-}
http:
  token: \${MCP_HTTP_TOKEN}
`;
