#!/usr/bin/env bash
# Step 5 - delete every billable/temporary resource of the prototype, in the
# safe order from Lab 3, then print a "nothing left" report for the screenshot.
#
#   ./99-cleanup.sh              # compute, network, ECR, logs, parameters, alarms
#   ./99-cleanup.sh --with-iam   # also the IAM users, groups, roles and policies
set -uo pipefail
cd "$(dirname "$0")" || exit 1
source ./00-vars.sh
WITH_IAM="${1:-}"
F_PROJECT="Name=tag:Project,Values=$PROJECT"

say "EC2 instances"
IDS=$(aws ec2 describe-instances --filters "$F_PROJECT" \
  "Name=instance-state-name,Values=pending,running,stopping,stopped" \
  --query 'Reservations[].Instances[].InstanceId' --output text)
if [ -n "$IDS" ]; then
  # shellcheck disable=SC2086
  aws ec2 terminate-instances --instance-ids $IDS >/dev/null
  # shellcheck disable=SC2086
  aws ec2 wait instance-terminated --instance-ids $IDS
  echo "terminated: $IDS"
else echo "none"; fi

say "NAT gateway + Elastic IP"
for nat in $(aws ec2 describe-nat-gateways --filter "$F_PROJECT" "Name=state,Values=pending,available" \
  --query 'NatGateways[].NatGatewayId' --output text); do
  aws ec2 delete-nat-gateway --nat-gateway-id "$nat" >/dev/null
  aws ec2 wait nat-gateway-deleted --nat-gateway-ids "$nat"
  echo "deleted $nat"
done
for eip in $(aws ec2 describe-addresses --filters "$F_PROJECT" --query 'Addresses[].AllocationId' --output text); do
  aws ec2 release-address --allocation-id "$eip" && echo "released $eip"
done

say "Bonus: S3 bucket, S3 endpoint, Lambda alert, SNS topic"
BUCKET="ride-assets-$ACCOUNT_ID"
aws s3 rb "s3://$BUCKET" --force >/dev/null 2>&1 && echo "deleted bucket $BUCKET"
for ep in $(aws ec2 describe-vpc-endpoints --filters "$F_PROJECT" --query 'VpcEndpoints[].VpcEndpointId' --output text); do
  aws ec2 delete-vpc-endpoints --vpc-endpoint-ids "$ep" >/dev/null && echo "deleted $ep"
done
aws lambda delete-function --function-name ride-alert >/dev/null 2>&1 && echo "deleted lambda ride-alert"
aws sns delete-topic --topic-arn "arn:aws:sns:$AWS_REGION:$ACCOUNT_ID:ride-alerts" 2>/dev/null && echo "deleted topic ride-alerts"

VPC=$(vpc_id)
if [ "$VPC" != "None" ] && [ -n "$VPC" ]; then
  F_VPC="Name=vpc-id,Values=$VPC"
  say "Internet gateway, subnets, route tables, security groups, VPC"
  for igw in $(aws ec2 describe-internet-gateways --filters "Name=attachment.vpc-id,Values=$VPC" \
    --query 'InternetGateways[].InternetGatewayId' --output text); do
    aws ec2 detach-internet-gateway --internet-gateway-id "$igw" --vpc-id "$VPC"
    aws ec2 delete-internet-gateway --internet-gateway-id "$igw" && echo "deleted $igw"
  done
  for subnet in $(aws ec2 describe-subnets --filters "$F_VPC" --query 'Subnets[].SubnetId' --output text); do
    aws ec2 delete-subnet --subnet-id "$subnet" && echo "deleted $subnet"
  done
  for rt in $(aws ec2 describe-route-tables --filters "$F_VPC" \
    --query 'RouteTables[?length(Associations[?Main==`true`])==`0`].RouteTableId' --output text); do
    aws ec2 delete-route-table --route-table-id "$rt" && echo "deleted $rt"
  done
  SGS=$(aws ec2 describe-security-groups --filters "$F_VPC" \
    --query 'SecurityGroups[?GroupName!=`default`].GroupId' --output text)
  # The groups reference each other, so remove their rules first.
  for sg in $SGS; do
    RULES=$(aws ec2 describe-security-groups --group-ids "$sg" --query 'SecurityGroups[0].IpPermissions' --output json)
    [ "$RULES" != "[]" ] && aws ec2 revoke-security-group-ingress --group-id "$sg" --ip-permissions "$RULES" >/dev/null
  done
  for sg in $SGS; do
    aws ec2 delete-security-group --group-id "$sg" >/dev/null && echo "deleted $sg"
  done
  aws ec2 delete-vpc --vpc-id "$VPC" && echo "deleted $VPC"
else
  say "VPC"; echo "none"
fi

say "Managed prefix list (only exists if you used the Lab 7 origin lock)"
for pl in $(aws ec2 describe-managed-prefix-lists --filters "Name=prefix-list-name,Values=ride-cloudflare-v4" \
  --query 'PrefixLists[].PrefixListId' --output text); do
  aws ec2 delete-managed-prefix-list --prefix-list-id "$pl" >/dev/null && echo "deleted $pl"
done

say "ECR repositories, log groups, parameters, alarms, key pair"
for repo in ride-client ride-server; do
  aws ecr delete-repository --repository-name "$repo" --force >/dev/null 2>&1 && echo "deleted ecr $repo"
done
for group in /ride/client /ride/server /ride/db /aws/lambda/ride-alert; do
  aws logs delete-log-group --log-group-name "$group" 2>/dev/null && echo "deleted log group $group"
done
for p in /ride/db/password /ride/client/tunnel-token /ride/server/pq-seed; do
  aws ssm delete-parameter --name "$p" >/dev/null 2>&1 && echo "deleted parameter $p"
done
ALARMS=$(aws cloudwatch describe-alarms --alarm-name-prefix ride- --query 'MetricAlarms[].AlarmName' --output text)
# shellcheck disable=SC2086
[ -n "$ALARMS" ] && aws cloudwatch delete-alarms --alarm-names $ALARMS && echo "deleted alarms: $ALARMS"
aws ec2 delete-key-pair --key-name ride-key >/dev/null 2>&1 && echo "deleted key pair ride-key"

if [ "$WITH_IAM" = "--with-iam" ]; then
  say "IAM users, groups, roles, policies"
  for row in "ride-frontend:$USER_FRONTEND" "ride-backend:$USER_BACKEND" "ride-dba:$USER_DBA" "ride-platform:$USER_PLATFORM"; do
    IFS=: read -r group user <<< "$row"
    aws iam remove-user-from-group --group-name "$group" --user-name "$user" 2>/dev/null
    aws iam delete-login-profile --user-name "$user" 2>/dev/null
    for mfa in $(aws iam list-mfa-devices --user-name "$user" --query 'MFADevices[].SerialNumber' --output text 2>/dev/null); do
      aws iam deactivate-mfa-device --user-name "$user" --serial-number "$mfa"
    done
    aws iam delete-user --user-name "$user" 2>/dev/null && echo "deleted user $user"
    for arn in "arn:aws:iam::$ACCOUNT_ID:policy/$group-policy" arn:aws:iam::aws:policy/IAMUserChangePassword; do
      aws iam detach-group-policy --group-name "$group" --policy-arn "$arn" 2>/dev/null
    done
    aws iam delete-group --group-name "$group" 2>/dev/null && echo "deleted group $group"
    arn="arn:aws:iam::$ACCOUNT_ID:policy/$group-policy"
    for v in $(aws iam list-policy-versions --policy-arn "$arn" \
      --query 'Versions[?IsDefaultVersion==`false`].VersionId' --output text 2>/dev/null); do
      aws iam delete-policy-version --policy-arn "$arn" --version-id "$v"
    done
    aws iam delete-policy --policy-arn "$arn" 2>/dev/null && echo "deleted policy $group-policy"
  done
  for role in ride-client-role ride-server-role ride-db-role ride-jump-role ride-github-deploy ride-alert-role; do
    aws iam remove-role-from-instance-profile --instance-profile-name "$role" --role-name "$role" 2>/dev/null
    aws iam delete-instance-profile --instance-profile-name "$role" 2>/dev/null
    for arn in $(aws iam list-attached-role-policies --role-name "$role" \
      --query 'AttachedPolicies[].PolicyArn' --output text 2>/dev/null); do
      aws iam detach-role-policy --role-name "$role" --policy-arn "$arn"
    done
    for name in $(aws iam list-role-policies --role-name "$role" --query 'PolicyNames[]' --output text 2>/dev/null); do
      aws iam delete-role-policy --role-name "$role" --policy-name "$name"
    done
    aws iam delete-role --role-name "$role" 2>/dev/null && echo "deleted role $role"
  done
fi

say "Verification - every list below must be empty"
echo "- instances:";      aws ec2 describe-instances --filters "$F_PROJECT" "Name=instance-state-name,Values=pending,running,stopping,stopped" --query 'Reservations[].Instances[].InstanceId' --output text
echo "- NAT gateways:";   aws ec2 describe-nat-gateways --filter "$F_PROJECT" "Name=state,Values=pending,available" --query 'NatGateways[].NatGatewayId' --output text
echo "- Elastic IPs:";    aws ec2 describe-addresses --filters "$F_PROJECT" --query 'Addresses[].AllocationId' --output text
echo "- VPCs:";           aws ec2 describe-vpcs --filters "Name=tag:Name,Values=ride-vpc" --query 'Vpcs[].VpcId' --output text
echo "- ECR repos:";      aws ecr describe-repositories --query 'repositories[?starts_with(repositoryName,`ride-`)].repositoryName' --output text
echo "- log groups:";     aws logs describe-log-groups --log-group-name-prefix /ride/ --query 'logGroups[].logGroupName' --output text
echo "- bonus bucket:";   aws s3api list-buckets --query 'Buckets[?starts_with(Name,`ride-assets-`)].Name' --output text
echo "- bonus lambda:";   aws lambda list-functions --query 'Functions[?FunctionName==`ride-alert`].FunctionName' --output text
echo "- parameters:";     aws ssm describe-parameters --parameter-filters "Key=Name,Option=BeginsWith,Values=/ride/" --query 'Parameters[].Name' --output text
echo
echo "Still to do by hand: delete the Cloudflare tunnel, DNS record, WAF/rate-limit rules and"
echo "Access application; delete the budget if you no longer need it."
