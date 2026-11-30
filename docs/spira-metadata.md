# Spira Metadata Retrieval

The tool fetches template and project metadata from the Spira REST API to understand what fields, values, and structures are available for mapping.

## What's Retrieved

| Category | Endpoint | Used For |
|----------|----------|----------|
| Priorities | `GET /project-templates/{id}/test-cases/priorities` | Value resolution (Priority column -> ID) |
| Statuses | `GET /project-templates/{id}/test-cases/statuses` | Value resolution (Status column -> ID) |
| Types | `GET /project-templates/{id}/test-cases/types` | Value resolution (Type column -> ID) |
| Custom Properties | `GET /project-templates/{id}/custom-properties/TestCase` | Column matching + value resolution |
| Custom List Values | `GET /project-templates/{id}/custom-lists/{listId}` | Resolving list property values to IDs |
| Users | `GET /projects/{id}/users` | Owner resolution |
| Components | `GET /projects/{id}/components?active_only=true&include_deleted=false` | Component resolution |
| Test Folders | `GET /projects/{id}/test-folders` | Folder reuse (don't recreate existing folders) |
| Test Set Folders | `GET /projects/{id}/test-set-folders` | Test Set folder reuse (Zephyr Test Set import) |

## Authentication

Uses HTTP Basic Auth: `Authorization: Basic base64(username:apiKey)`.

The connection is validated by calling `GET /projects/{projectId}` — if it returns the project details, credentials are valid.

## PascalCase Normalisation

The Spira REST API returns PascalCase JSON (e.g., `Name`, `PriorityId`, `CustomPropertyTypeId`). Our internal types use camelCase. The normalisation happens in `src/spira/metadata.ts` — a single boundary layer that maps API responses to our domain types:

```typescript
// API returns:     { "PriorityId": 3, "Name": "3 - Medium", "Active": true }
// Internal type:   { priorityId: 3, name: "3 - Medium", active: true }
```

This means:
- Request bodies stay PascalCase (what Spira expects)
- Internal logic uses camelCase (TypeScript convention)
- The mapping happens once, in one place

## Custom Properties

Custom properties are defined at the template level. Each has:
- `propertyNumber` (1-30): the slot position
- `name`: the display name (what users see)
- `customPropertyTypeId`: 1=Text, 2=Integer, 3=Decimal, 4=Boolean, 5=Date, 6=List, 7=MultiList, 8=User
- `customListId`: for List/MultiList types, references a custom list with predefined values

The column matcher uses the custom property `name` to match spreadsheet columns. The value resolver uses the list values to map source text to IDs.

## Custom List Values

For each custom property of type List (6) or MultiList (7), the tool fetches the associated list's values. These are used by:
- The value resolver (heuristic matching of source values to list entry names)
- The LLM prompt (so it knows what valid values exist)
- The validator (checking that mapped values are valid entries)

## Custom Property Serialization

The Spira API uses different value fields depending on the custom property type:

| Type ID | Type Name | Value Field | Format |
|---------|-----------|-------------|--------|
| 1 | Text | `StringValue` | String |
| 2 | Integer | `IntegerValue` | Number |
| 3 | Decimal | `IntegerValue` | Number |
| 4 | Boolean | `BooleanValue` | Boolean |
| 5 | Date | `DateTimeValue` | ISO string |
| 6 | List (single-select) | `IntegerValue` | List entry ID |
| 7 | MultiList | `IntegerListValue` | Array of list entry IDs |
| 8 | User | `IntegerValue` | User ID |

**Important:** Single-select List (type 6) uses `IntegerValue`, NOT `IntegerListValue`. The API silently accepts `IntegerListValue` for type 6 but does not persist the value.

**Empty values:** a list value ID must be a positive integer. `Number("")` is `0`, and Spira stores `IntegerListValue: [0]` without complaint, leaving a value that isn't in the list. The serializer drops anything that isn't a positive integer, and the Zephyr resolver skips empty source values before that.

## Template Write Endpoints (provisioning)

"Apply to Spira now" writes to the template with these endpoints (see `src/spira/client.ts` and `src/provisioner/apply.ts`):

| Operation | Endpoint |
|-----------|----------|
| Create a custom list | `POST /project-templates/{tid}/custom-lists` |
| Read a list (returns the list object; values are in `Values`) | `GET /project-templates/{tid}/custom-lists/{listId}` |
| Add list values | `POST /project-templates/{tid}/custom-lists/{listId}/values` |
| Create a custom field | `POST /project-templates/{tid}/custom-properties` |
| Delete a custom field (rollback) | `DELETE /project-templates/{tid}/custom-properties/{id}` |
| Create a component | `POST /projects/{id}/components` |

**Gotchas found against a live instance:**
- **`PropertyNumber` must be sent.** Without it Spira stores the field in slot 0, which is invalid and stops Spira opening any test case in the product. The client picks the first free slot (1–30).
- **Spira's reply can't be trusted.** The POST returns 200 with what looks like a correct field. The client re-reads the template and deletes the field if the stored record is wrong.
- **List bindings can't be set through the API.** Creating a List/MultiList field with a `CustomList`, or PUTting the list onto it afterwards, returns 200 but the field is stored with no list. The PUT only updates name, deleted flag and options. So the client refuses to create types 6 and 7, and Apply asks an admin to create them in the UI with the list the tool created.
- **Broken fields can be deleted** through the API, which is how a broken template is repaired.

## Test Set Endpoints (Zephyr import)

When importing a Zephyr bundle that includes a test cycle, the tool also uses the Test Set endpoints to create a Spira Test Set and map its member test cases in order:

| Operation | Endpoint |
|-----------|----------|
| List test set folders | `GET /projects/{id}/test-set-folders` |
| Create a test set folder | `POST /projects/{id}/test-set-folders` |
| Create a test set | `POST /projects/{id}/test-sets` |
| Add a test case to a set | `POST /projects/{id}/test-sets/{testSetId}/test-case-mapping/{testCaseId}` |
| Read the set's mappings | `GET /projects/{id}/test-sets/{testSetId}/test-case-mapping` |
| Update a mapping (set `Position`) | `PUT /projects/{id}/test-sets/{testSetId}/test-case-mapping` |

**Ordering gotcha:** the add-mapping endpoint cannot set `Position`. To preserve the Zephyr cycle's execution order, members are added first, then the mappings are re-read and PUT back one at a time with sequential `Position` values. Spira ignores a `Position` change that collides with one already in use, so updates are applied in descending target-position order. See `src/importer/test-set-importer.ts`.

## Partial Failure Handling

Each metadata category is fetched independently. If one fails (e.g., a 406 on components), the failure is logged and the pipeline continues with whatever metadata was successfully retrieved. The heuristics and LLM work with available data rather than failing entirely.

## Template ID Resolution

The template ID is obtained during authentication — the `GET /projects/{id}` response includes `ProjectTemplateId`. All template-scoped calls use this ID automatically.
