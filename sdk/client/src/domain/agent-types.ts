import type { operations } from '../generated-api.js';

// Ferae is the authority for group status, permissions and wire types. The
// standalone SDK uses its own host and cannot supply identifiers here.
export type AgentGroupInput = operations['post_projects__projectId_agent_groups']['requestBody']['content']['application/json'];
export type TaskSpec = AgentGroupInput['tasks'][number];
export type AgentAction = operations['post_agent_groups__id_actions']['requestBody']['content']['application/json'];
export type AgentGroups = operations['get_projects__projectId_agent_groups']['responses'][200]['content']['application/json'];
export type AgentGroup = operations['get_agent_groups__id']['responses'][200]['content']['application/json'];
export type AgentTask = AgentGroup['tasks'][number];
export type AgentBudget = AgentGroup['budget'];
export type History = operations['get_agent_groups__id_history']['responses'][200]['content']['application/json'];
export type AgentEvent = History['items'][number];
export type AgentOptions = operations['get_projects__projectId_agent_options']['responses'][200]['content']['application/json'];
type Preview = operations['post_projects__projectId_agent_skill_preview'];
export type SkillInput = Preview['requestBody']['content']['application/json'];
export type SkillPreview = Preview['responses'][200]['content']['application/json'];
export type ToolOption = AgentOptions['tools'][number];
export type Proposal = operations['get_agent_proposals__id']['responses'][200]['content']['application/json'];
export type Accepted = operations['post_agent_proposals__id_accept']['responses'][200]['content']['application/json'];
export type Protection = operations['get_artifacts__id_agent_protection']['responses'][200]['content']['application/json'];
export type Steps = operations['get_agent_runs__id_steps']['responses'][200]['content']['application/json'];
export type Executions = operations['get_agent_runs__id_execution']['responses'][200]['content']['application/json'];
export type Acceptance = operations['post_agent_proposals__id_accept']['requestBody']['content']['application/json'];
export type SetProtection = operations['put_artifacts__id_agent_protection']['requestBody']['content']['application/json'];
