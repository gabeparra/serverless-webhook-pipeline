import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CloudFormationClient,
  DescribeStackResourcesCommand,
} from "@aws-sdk/client-cloudformation";
import {
  GetRolePolicyCommand,
  IAMClient,
  ListAttachedRolePoliciesCommand,
  ListRolePoliciesCommand,
} from "@aws-sdk/client-iam";
import { stack } from "./helpers.mjs";

const iam = new IAMClient({});
const asList = (value) => (Array.isArray(value) ? value : [value]);

/**
 * LocalStack does not enforce IAM, so this cannot prove that the policies are sufficient.
 * It checks what the deployed roles say, after the SAM transform: that nothing was attached
 * behind the template's back and that no statement reaches beyond this stack's resources.
 */
test("every function role has only inline statements scoped to this stack's resources", async () => {
  const { StackResources } = await new CloudFormationClient({}).send(
    new DescribeStackResourcesCommand({ StackName: stack.stackName }),
  );
  const roles = StackResources.filter((resource) => resource.ResourceType === "AWS::IAM::Role");
  const functions = StackResources.filter(
    (resource) => resource.ResourceType === "AWS::Lambda::Function",
  );
  assert.equal(roles.length, functions.length, "one role per function, and no other roles");

  for (const { PhysicalResourceId: RoleName } of roles) {
    const attached = await iam.send(new ListAttachedRolePoliciesCommand({ RoleName }));
    assert.deepEqual(attached.AttachedPolicies, [], `${RoleName} has no managed policies`);

    const { PolicyNames } = await iam.send(new ListRolePoliciesCommand({ RoleName }));
    assert.equal(PolicyNames.length, 1, `${RoleName} has one inline policy`);
    const { PolicyDocument } = await iam.send(
      new GetRolePolicyCommand({ RoleName, PolicyName: PolicyNames[0] }),
    );
    const { Statement } = JSON.parse(decodeURIComponent(PolicyDocument));

    for (const statement of Statement) {
      assert.equal(statement.Effect, "Allow");
      for (const action of asList(statement.Action)) {
        assert.ok(!action.includes("*"), `${RoleName}: ${action} is a single action`);
      }
      for (const resource of asList(statement.Resource)) {
        assert.ok(resource.includes(stack.stackName), `${RoleName}: ${resource} is in this stack`);
        // The one wildcard allowed is the stream part of the function's own log group ARN.
        const withoutLogStreams = resource.replace(/^(arn:aws:logs:.*:log-group:[^*]+):\*$/, "$1");
        assert.ok(!withoutLogStreams.includes("*"), `${RoleName}: ${resource} names one resource`);
      }
    }
  }
});
