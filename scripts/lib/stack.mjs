import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";

/**
 * Reads the stack outputs and works out the API base URL. The SDK clients pick up
 * AWS_ENDPOINT_URL on their own; only the API Gateway URL has a LocalStack-specific form.
 */
export async function loadStack(stackName = process.env.STACK ?? "webhook-pipeline") {
  const { Stacks } = await new CloudFormationClient({}).send(
    new DescribeStacksCommand({ StackName: stackName }),
  );
  const outputs = Object.fromEntries(
    Stacks[0].Outputs.map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]),
  );
  const endpoint = process.env.AWS_ENDPOINT_URL;
  const apiBaseUrl = endpoint
    ? `${endpoint}/_aws/execute-api/${outputs.ApiId}/${outputs.StageName}`
    : outputs.ApiUrl;
  return { ...outputs, stackName, apiBaseUrl };
}
